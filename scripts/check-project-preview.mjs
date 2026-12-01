/**
 * 回归：「运行项目」必须按入口内容选真正的服务入口，并给出正确的启动方式。
 *
 * 现场：ComfyUI 根目录 main.py 是 aiohttp 启动器，真正的 FastAPI 入口在
 * api_server/main.py。旧实现固定先命中 main.py，于是执行了一个与本次改动无关的
 * 入口，报出 `ModuleNotFoundError: utils.install_util`，且错误信息只显示了
 * cv2 的 objc 重复类告警。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const preview = require('../server/project-preview.cjs')

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'project-preview-'))

try {
  // 根入口：aiohttp 启动器（旧实现会在这里命中 main.py）。
  fs.writeFileSync(
    path.join(temp, 'main.py'),
    [
      'from aiohttp import web',
      '',
      'def main():',
      '    web.run_app(web.Application())',
      '',
      "if __name__ == '__main__':",
      '    main()',
      '',
    ].join('\n'),
  )

  // 真正的 FastAPI 入口：只有模块级 app 对象，没有 uvicorn.run。
  fs.mkdirSync(path.join(temp, 'api_server'))
  fs.writeFileSync(path.join(temp, 'api_server', '__init__.py'), '')
  fs.writeFileSync(
    path.join(temp, 'api_server', 'main.py'),
    [
      'from fastapi import FastAPI',
      '',
      'app = FastAPI(title="API Server")',
      '',
      '@app.get("/healthz")',
      'async def healthz():',
      '    return {"status": "healthy"}',
      '',
    ].join('\n'),
  )

  // 历史兼容入口：函数内构造 app，__main__ 里自己跑 uvicorn。
  fs.mkdirSync(path.join(temp, 'app'))
  fs.writeFileSync(
    path.join(temp, 'app', 'main.py'),
    [
      'from fastapi import FastAPI',
      '',
      'def create_fastapi_app():',
      '    app = FastAPI()',
      '    return app',
      '',
      "if __name__ == '__main__':",
      '    import uvicorn',
      '    uvicorn.run(create_fastapi_app(), host="0.0.0.0", port=8000)',
      '',
    ].join('\n'),
  )

  const entry = preview.findPythonServerEntry(temp)
  assert.equal(entry, 'api_server/main.py', 'module-level FastAPI app must win over a launcher script')

  const plan = preview.detectProjectRunPlan(temp, { userLine: '运行项目' })
  assert.equal(plan.kind, 'python')
  assert.equal(plan.entryRel, 'api_server/main.py')

  const spec = preview.buildPythonLaunchSpec(temp, 'api_server/main.py', 8123)
  assert.equal(spec.mode, 'uvicorn', 'FastAPI app without __main__ must be started via uvicorn')
  assert.equal(spec.url, 'http://127.0.0.1:8123')
  assert.equal(spec.port, 8123)
  assert.deepEqual(spec.args.slice(0, 4), ['-m', 'uvicorn', 'api_server.main:app', '--host'])
  assert.ok(spec.args.includes('8123'))
  assert.match(spec.command, /uvicorn api_server\.main:app --host 127\.0\.0\.1 --port 8123/)

  // 自带 runner 的脚本继续直接执行，不要被擅自改成 module:app。
  const direct = preview.buildPythonLaunchSpec(temp, 'main.py', 8123)
  assert.equal(direct.mode, 'direct')
  assert.deepEqual(direct.args, [path.join(temp, 'main.py')])

  // 通用规则：入口（或它直接导入的本地模块）提供网页时，优先于纯接口微服务。
  // 根启动器只负责 import server 并启动、静态目录在 server.py 里，这是常见形态。
  const uiTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-entry-'))
  try {
    fs.writeFileSync(
      path.join(uiTemp, 'main.py'),
      [
        'import asyncio',
        'from server import make_app',
        '',
        'async def _serve():',
        '    app = make_app()',
        '    await app.start()',
        '',
        "if __name__ == '__main__':",
        '    asyncio.run(_serve())',
        '',
      ].join('\n'),
    )
    fs.writeFileSync(
      path.join(uiTemp, 'server.py'),
      [
        'from aiohttp import web',
        '',
        'def make_app():',
        '    app = web.Application()',
        "    web.static('/', 'web')",
        '    return app',
        '',
      ].join('\n'),
    )
    fs.mkdirSync(path.join(uiTemp, 'api_server'))
    fs.writeFileSync(path.join(uiTemp, 'api_server', '__init__.py'), '')
    fs.writeFileSync(
      path.join(uiTemp, 'api_server', 'main.py'),
      ['from fastapi import FastAPI', '', 'app = FastAPI()', ''].join('\n'),
    )

    const uiPlan = preview.detectProjectRunPlan(uiTemp, {
      userLine: '运行项目',
      hint: '运行项目',
      preferPython: true,
    })
    assert.equal(uiPlan.kind, 'python')
    assert.equal(uiPlan.entryRel, 'main.py', '提供网页的入口必须优先于纯接口微服务')
    // 命令保持项目自己的启动方式，不注入框架专属参数（端口由终端输出识别）。
    const uiSpec = preview.buildPythonLaunchSpec(uiTemp, 'main.py', 8123)
    assert.equal(uiSpec.mode, 'direct')
    assert.deepEqual(uiSpec.args, [path.join(uiTemp, 'main.py')])
    const uiPrepared = await preview.prepareTerminalCommand(uiPlan)
    assert.doesNotMatch(uiPrepared.terminalCommand, /--port\b/, '不得给任意项目写死 --port 参数')
  } finally {
    fs.rmSync(uiTemp, { recursive: true, force: true })
  }

  // 在集成终端运行：命令里写死的端口要换成空闲端口，避免上次残留进程占用 8000。
  const prepared = await preview.prepareTerminalCommand(plan)
  assert.ok(prepared.port > 0, 'terminal run must allocate a free port')
  assert.equal(prepared.url, `http://127.0.0.1:${prepared.port}`)
  assert.match(prepared.terminalCommand, new RegExp(`--port ${prepared.port}\\b`))
  assert.doesNotMatch(prepared.terminalCommand, /--port 8000\b/)

  // 没有端口的命令（npm run dev）保持原样。
  const npmPlan = { ok: true, terminalCommand: 'npm run dev' }
  const npmPrepared = await preview.prepareTerminalCommand(npmPlan)
  assert.equal(npmPrepared.terminalCommand, 'npm run dev')
  assert.equal(npmPrepared.port, undefined)

  // 启动失败必须归纳出真正的 Traceback，而不是 cv2 的 objc 告警。
  const noisy = [
    'objc[71991]: Class AVFFrameReceiver is implemented in both /a/libavdevice.dylib (0x1) and /b/libavdevice.dylib (0x2). This may cause spurious casting failures and mysterious crashes. One of the duplicates must be removed or renamed.',
    'objc[71991]: Class AVFAudioReceiver is implemented in both /a/libavdevice.dylib (0x3) and /b/libavdevice.dylib (0x4). This may cause spurious casting failures and mysterious crashes.',
    'Traceback (most recent call last):',
    '  File "/tmp/main.py", line 211, in <module>',
    '    main()',
    "ModuleNotFoundError: No module named 'utils.install_util'; 'utils' is not a package",
  ].join('\n')
  const cleaned = preview.summarizePythonFailure(noisy)
  assert.match(cleaned, /^Traceback \(most recent call last\):/)
  assert.match(cleaned, /ModuleNotFoundError: No module named 'utils\.install_util'/)
  assert.doesNotMatch(cleaned, /objc\[/)
  assert.doesNotMatch(cleaned, /spurious casting failures/)

  // API 服务根路径常是 404：不能把根地址当入口给用户（浏览器只会显示 {"detail":"Not Found"}）。
  const http = require('node:http')
  const server = http.createServer((req, res) => {
    if (req.url === '/docs') {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('<html>docs</html>')
      return
    }
    if (req.url === '/openapi.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          openapi: '3.1.0',
          info: { title: 'API Server', version: '1.0.0' },
          paths: {
            '/healthz': { get: { summary: 'Health check' } },
            '/items/{id}': { post: { operationId: 'create_item' } },
          },
        }),
      )
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end('{"detail":"Not Found"}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address()
    const landing = await preview.pickLandingUrl(`http://127.0.0.1:${port}`)
    assert.equal(landing.status, 200)
    // /docs 依赖外部 CDN（实测会抖动），只要 openapi.json 可读就固定用本地接口视图
    assert.equal(landing.localViewer, true, 'docs 入口必须用本地接口视图，避免空白页')
    const viewer = new URL(landing.url)
    assert.equal(viewer.pathname, '/workbench/openapi-view')
    assert.equal(viewer.searchParams.get('url'), `http://127.0.0.1:${port}`)
    assert.equal(landing.nativeDocsUrl, `http://127.0.0.1:${port}/docs`)

    // CDN 不可达时的回退：从 openapi.json 读出真实接口清单
    const summary = await preview.fetchOpenApiSummary(`http://127.0.0.1:${port}`)
    assert.equal(summary.ok, true)
    assert.equal(summary.title, 'API Server')
    assert.deepEqual(
      summary.endpoints.map((e) => `${e.method} ${e.path}`).sort(),
      ['GET /healthz', 'POST /items/{id}'],
    )
    assert.equal(summary.endpoints.find((e) => e.path === '/healthz').summary, 'Health check')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }

  // 有网页的应用：根路径返回 HTML → 直接就是页面。
  const webApp = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<html>app</html>')
      return
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('not found')
  })
  await new Promise((resolve) => webApp.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = webApp.address()
    const landing = await preview.pickLandingUrl(`http://127.0.0.1:${port}`)
    assert.equal(landing.status, 200)
    assert.equal(landing.url, `http://127.0.0.1:${port}/`, 'HTML 根路径就是要打开的页面')
    assert.equal(landing.localViewer, undefined)
    // 托管预览路径：dev server 打印的根地址解析后仍是这个页面。
    const resolved = await preview.resolvePageUrl(`http://127.0.0.1:${port}`)
    assert.equal(resolved.url, `http://127.0.0.1:${port}/`)
    assert.equal(resolved.status, 200)
  } finally {
    await new Promise((resolve) => webApp.close(resolve))
  }

  // 纯 JSON 服务：/healthz、/inference/metrics 返回 200，但它们不是页面。
  // 访问地址绝不能指向这些接口（浏览器只会显示 {"status": ...}）。
  const jsonApi = http.createServer((req, res) => {
    if (req.url === '/healthz' || req.url === '/inference/metrics') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"status":"ok"}')
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end('{"detail":"Not Found"}')
  })
  await new Promise((resolve) => jsonApi.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = jsonApi.address()
    const base = `http://127.0.0.1:${port}`
    const landing = await preview.pickLandingUrl(base)
    assert.equal(landing.status, 0, '没有 HTML 页面时不能报告为可打开')
    assert.equal(landing.listening, true, '服务已监听要如实告诉用户')
    assert.equal(landing.url, base, '不能把 /healthz 等 JSON 接口当成页面地址')

    // 托管预览（不经过终端）也要同一套规则：进程打印的接口地址、根地址都不能变成页面。
    const printedEndpoint = await preview.resolvePageUrl(`${base}/inference/metrics`)
    assert.equal(printedEndpoint.url, null, '服务自己打印的接口地址也不能当页面打开')
    const printedRoot = await preview.resolvePageUrl(`${base}/`)
    assert.equal(printedRoot.url, null, '托管预览不能把 JSON 根地址当页面')
    assert.equal(printedRoot.listening, true)
  } finally {
    await new Promise((resolve) => jsonApi.close(resolve))
  }

  // 根路径是 JSON、但暴露了 openapi.json：用本地接口视图，而不是根路径的原始 JSON。
  const jsonRootApi = http.createServer((req, res) => {
    if (req.url === '/' || req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"status":"healthy"}')
      return
    }
    if (req.url === '/openapi.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          openapi: '3.1.0',
          info: { title: 'JSON API' },
          paths: { '/healthz': { get: {} } },
        }),
      )
      return
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('not found')
  })
  await new Promise((resolve) => jsonRootApi.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = jsonRootApi.address()
    const landing = await preview.pickLandingUrl(`http://127.0.0.1:${port}`)
    assert.equal(landing.localViewer, true, '根路径是 JSON 时不能当页面')
    const viewer = new URL(landing.url)
    assert.equal(viewer.pathname, '/workbench/openapi-view')
    assert.equal(viewer.searchParams.get('url'), `http://127.0.0.1:${port}`)
  } finally {
    await new Promise((resolve) => jsonRootApi.close(resolve))
  }

  // run_project 工具：agent 模式可启动/复用当前工作区的预览，ask 模式被拒绝。
  fs.writeFileSync(path.join(temp, 'index.html'), '<!doctype html><title>fixture</title><h1>ok</h1>')
  try {
    const started = await preview.startProjectPreview(temp, { entryRel: 'index.html' })
    assert.equal(started.ok, true, 'static preview starts for the tool fixture')
    const { runTool } = await import('../server/host-agent-loop.mjs')
    const ctx = {
      root: temp,
      mode: 'agent',
      userLine: '把项目跑起来',
      writtenPaths: new Set(),
      readPaths: new Set(),
      filePatches: new Map(),
      confirmedAppliedPaths: new Set(),
    }
    const reused = await runTool('run_project', {}, ctx)
    assert.equal(reused.ok, true, 'run_project succeeds in agent mode')
    assert.equal(reused.reused, true, 'an already-running preview is reused, not restarted')
    assert.equal(reused.url, started.url, 'run_project returns the real landing url')
    assert.equal(reused.port, started.port, 'run_project reports the real port')
    const denied = await runTool('run_project', {}, { ...ctx, mode: 'ask' })
    assert.equal(denied.ok, false, 'ask mode cannot start a project')
  } finally {
    await preview.stopPreview()
  }

  console.log(
    'check-project-preview: ok (content-ranked python entry, runner launch, clean failure output, API landing url, openapi fallback, run_project reuse)',
  )
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
