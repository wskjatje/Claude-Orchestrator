#!/usr/bin/env node
/**
 * 打包后冒烟（硬门禁）：
 * 1) asar / backend / better-sqlite3≥13
 * 2) 用打包内 Electron（ELECTRON_RUN_AS_NODE）拉起 Bridge+UI，校验浏览器可达
 * 3) 清除 ELECTRON_RUN_AS_NODE 后启动完整 GUI，再校验端口
 * 任一失败非零退出。
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DESKTOP = path.join(ROOT, 'desktop')
const RELEASE = path.join(DESKTOP, 'release')
const { productName } = JSON.parse(fs.readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'))
const appFilename = `${productName}.app`

const FIXTURE_FILE = 'packaged-smoke.txt'
const FIXTURE_TEXT = 'isolated packaged workspace\n'

function findApp() {
  const env = process.env.PACKAGED_APP?.trim()
  if (env && fs.existsSync(env)) return env
  for (const c of [
    path.join(RELEASE, 'mac-arm64', appFilename),
    path.join(RELEASE, 'mac', appFilename),
  ]) {
    if (fs.existsSync(c)) return c
  }
  return null
}

function electronBin(appPath) {
  const macos = path.join(appPath, 'Contents', 'MacOS')
  const bins = fs.readdirSync(macos).filter((n) => !n.startsWith('.'))
  if (!bins.length) throw new Error(`无可执行文件：${macos}`)
  return path.join(macos, bins[0])
}

async function availablePorts() {
  const servers = [net.createServer(), net.createServer(), net.createServer()]
  try {
    const [httpPort, uiPort, wsPort] = await Promise.all(servers.map(async (server) => {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      return server.address().port
    }))
    return { httpPort, uiPort, wsPort }
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
  }
}

function portEnv({ httpPort, uiPort, wsPort }) {
  return {
    WORKBENCH_HTTP_PORT: String(httpPort),
    WORKBENCH_UI_PORT: String(uiPort),
    WORKBENCH_WS_PORT: String(wsPort),
  }
}

function launch(bin, args, options) {
  const child = spawn(bin, args, options)
  child.on('error', (error) => console.error('[smoke] 子进程启动失败：', error.message))
  return child
}

async function stopChild(child, { group = false } = {}) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  const closed = new Promise((resolve) => child.once('close', resolve))
  const signal = (name) => {
    try {
      if (group) process.kill(-child.pid, name)
      else child.kill(name)
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  signal('SIGTERM')
  if (await Promise.race([closed.then(() => true), delay(2500, false, { ref: false })])) return
  signal('SIGKILL')
  await closed
}

function fetchText(url, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () =>
        resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }),
      )
    })
    req.on('timeout', () => {
      req.destroy()
      reject(new Error(`timeout ${url}`))
    })
    req.on('error', reject)
  })
}

async function waitOk(url, attempts = 80, ms = 250) {
  let last = ''
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchText(url)
      if (res.status >= 200 && res.status < 400) return res
      last = `HTTP ${res.status}`
    } catch (e) {
      last = e instanceof Error ? e.message : String(e)
    }
    await new Promise((r) => setTimeout(r, ms))
  }
  throw new Error(`${url} 未就绪：${last}`)
}

function assertAsar(appPath) {
  const asar = path.join(appPath, 'Contents', 'Resources', 'app.asar')
  if (!fs.existsSync(asar)) throw new Error(`缺少 app.asar：${asar}`)
  const list = spawnSync(path.join(DESKTOP, 'node_modules', '.bin', 'asar'), ['list', asar], {
    encoding: 'utf8',
  })
  const out = `${list.stdout || ''}${list.stderr || ''}`
  if (list.status !== 0) throw new Error(`asar list 失败：${out}`)
  for (const need of [
    '/bridge-constants.mjs',
    '/runtime.mjs',
    '/preload.cjs',
    '/main.mjs',
    '/shell-env.mjs',
    '/updater.mjs',
    '/node_modules/ws/package.json',
  ]) {
    if (!out.includes(need)) throw new Error(`asar 缺少 ${need}`)
  }
  if (out.includes('/ensure-dev-bridge.mjs')) throw new Error('asar 不应包含 ensure-dev-bridge.mjs')
  console.log('[smoke] asar 结构 OK')
}

function assertBackend(appPath) {
  const backend = path.join(appPath, 'Contents', 'Resources', 'backend')
  const serverIndex = path.join(backend, 'server', 'index.mjs')
  const uiIndex = path.join(backend, 'web-dist', 'index.html')
  const sqlitePkg = path.join(
    backend,
    'server',
    'vendor',
    'cad',
    'node_modules',
    'better-sqlite3',
    'package.json',
  )
  if (!fs.existsSync(serverIndex)) throw new Error(`缺少后端：${serverIndex}`)
  if (!fs.existsSync(uiIndex)) throw new Error(`缺少前端：${uiIndex}`)
  if (!fs.existsSync(sqlitePkg)) throw new Error(`缺少 better-sqlite3：${sqlitePkg}`)
  const ver = JSON.parse(fs.readFileSync(sqlitePkg, 'utf8')).version
  if (!(Number(String(ver).split('.')[0]) >= 13)) {
    throw new Error(`打包内 better-sqlite3 须 ≥13，当前 ${ver}`)
  }
  // P2-4：shared/ 与 orch 续写必须进包（禁止缺 direct-chat-policy / continue）
  const sharedPolicy = path.join(backend, 'shared', 'direct-chat-policy.mjs')
  if (!fs.existsSync(sharedPolicy)) {
    throw new Error(`打包缺少 shared/direct-chat-policy.mjs：${sharedPolicy}`)
  }
  const orchCandidates = [
    path.join(backend, 'server', 'vendor', 'cad', 'local-mcp-orchestrator.js'),
    path.join(backend, 'vendor', 'cad', 'local-mcp-orchestrator.js'),
  ]
  const orchPath = orchCandidates.find((p) => fs.existsSync(p))
  if (!orchPath) throw new Error('打包缺少 local-mcp-orchestrator.js')
  const orchSrc = fs.readFileSync(orchPath, 'utf8')
  if (!/maxContinues|auto-continue|looksLikeIncompleteAssistantReply/.test(orchSrc)) {
    throw new Error('打包 orch 缺少续写符号（maxContinues / auto-continue）')
  }
  if (!/direct-chat-policy/.test(orchSrc)) {
    throw new Error('打包 orch 未引用 direct-chat-policy')
  }
  console.log(`[smoke] backend OK (better-sqlite3 ${ver}; shared+continue OK)`)
  return backend
}

function spawnPackagedNode(bin, scriptAbs, envExtra, logFd) {
  const serverDir = path.dirname(scriptAbs)
  const backendRoot = path.dirname(serverDir)
  const nodePath = [
    path.join(backendRoot, 'node_modules'),
    path.join(serverDir, 'vendor', 'cad', 'node_modules'),
  ]
    .filter((p) => fs.existsSync(p))
    .join(path.delimiter)

  return launch(bin, [scriptAbs], {
    cwd: serverDir,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      NODE_PATH: nodePath,
      MCP_STARTUP_HEALTH: 'defer',
      ...envExtra,
    },
    stdio: ['ignore', logFd, logFd],
  })
}

async function assertServices({ httpPort, uiPort }) {
  for (const [url, label] of [
    [`http://127.0.0.1:${httpPort}/health`, 'Bridge /health'],
    [`http://127.0.0.1:${uiPort}/api/health`, 'UI /api/health'],
  ]) {
    const health = await waitOk(url)
    if (JSON.parse(health.body).ok !== true) throw new Error(`${label} 返回异常`)
    console.log(`[smoke] ${label} OK`)
  }
  const page = await waitOk(`http://127.0.0.1:${uiPort}/`)
  if (!/html|doctype|script/i.test(page.body)) throw new Error('UI 首页响应异常')
  console.log('[smoke] UI 首页可访问')
  await assertRpcChannels(uiPort)
  const file = await postRpc(uiPort, 'workspace:readTextFile', [FIXTURE_FILE])
  if (file.status !== 200 || file.data?.ok !== true || file.data.text !== FIXTURE_TEXT) {
    throw new Error('打包应用无法读取隔离工作区文件')
  }
  console.log('[smoke] 隔离工作区文件读取正常')
}

async function smokeHeadlessServices(bin, backend, logFd, profile, workspace) {
  console.log('[smoke] 无 GUI：启动打包 Bridge + UI…')
  const ports = await availablePorts()
  const env = {
    ...portEnv(ports),
    CLAUDE_ORCHESTRATOR_USER_DATA: profile,
    CLAUDE_ORCHESTRATOR_PROJECT_ROOT: workspace,
    WORKBENCH_WORKSPACE: workspace,
  }
  const bridge = spawnPackagedNode(bin, path.join(backend, 'server', 'index.mjs'), env, logFd)
  const ui = spawnPackagedNode(bin, path.join(backend, 'server', 'packaged-ui-server.mjs'), {
    ...env,
    WEB_STATIC_DIR: path.join(backend, 'web-dist'),
  }, logFd)
  try {
    await assertServices(ports)
  } finally {
    await Promise.all([stopChild(ui), stopChild(bridge)])
  }
}

async function postRpc(uiPort, channel, args = []) {
  const body = JSON.stringify({ channel, args })
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: uiPort,
        path: '/api/rpc',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 15000,
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let data = null
          try {
            data = text ? JSON.parse(text) : null
          } catch {
            data = { raw: text }
          }
          resolve({ status: res.statusCode || 0, data })
        })
      },
    )
    req.on('timeout', () => {
      req.destroy()
      reject(new Error(`RPC timeout ${channel}`))
    })
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

async function assertRpcChannels(uiPort) {
  for (const channel of [
    'chat-settings:get',
    'cloud-providers:status',
    'ollama:listModels',
  ]) {
    const args = channel === 'ollama:listModels' ? ['http://127.0.0.1:11434'] : []
    const r = await postRpc(uiPort, channel, args)
    if (r.status !== 200 || !r.data || typeof r.data !== 'object') {
      throw new Error(`RPC ${channel} HTTP ${r.status}`)
    }
    // 没有运行 Ollama 时允许返回业务错误，但 RPC 本身必须有有效响应。
    if (channel !== 'ollama:listModels' && r.data.ok === false) {
      throw new Error(`RPC ${channel} 失败：${r.data.error || '返回失败状态'}`)
    }
    console.log(`[smoke] RPC ${channel} OK (HTTP ${r.status})`)
  }
}

async function waitForGuiPorts(child, logPath, offset) {
  for (let i = 0; i < 180; i++) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`GUI 在启动阶段退出：${child.signalCode || child.exitCode}`)
    }
    const log = fs.readFileSync(logPath).subarray(offset).toString('utf8')
    const bridge = log.match(/\[bridge\] HTTP RPC http:\/\/127\.0\.0\.1:(\d+)/)
    const ui = log.match(/\[ui\] http:\/\/127\.0\.0\.1:(\d+)/)
    if (bridge && ui) return { httpPort: Number(bridge[1]), uiPort: Number(ui[1]) }
    await delay(250)
  }
  throw new Error('未获取到 GUI 实际启动的 Bridge 与 UI 端口')
}

async function smokeGui(bin, logFd, logPath, profile, workspace) {
  console.log('[smoke] GUI：使用独立用户数据目录启动完整应用…')
  const preferredPorts = await availablePorts()
  const env = { ...process.env, ...portEnv(preferredPorts), WORKBENCH_WORKSPACE: workspace }
  delete env.ELECTRON_RUN_AS_NODE
  const offset = fs.fstatSync(logFd).size
  const child = launch(bin, [`--user-data-dir=${profile}`], {
    env,
    stdio: ['ignore', logFd, logFd],
    detached: true,
  })
  try {
    const ports = await waitForGuiPorts(child, logPath, offset)
    await assertServices(ports)
  } finally {
    await stopChild(child, { group: true })
  }
}

const appPath = findApp()
if (!appPath) {
  console.error(`[smoke] 未找到 ${appFilename}`)
  process.exit(1)
}

fs.mkdirSync(RELEASE, { recursive: true })
const logPath = path.resolve(process.env.PACKAGED_SMOKE_LOG || path.join(RELEASE, 'smoke-packaged.log'))
const logFd = fs.openSync(logPath, 'w')
const scope = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-packaged-smoke-'))
const workspace = path.join(scope, 'workspace')

try {
  console.log(`[smoke] ${appPath}`)
  assertAsar(appPath)
  const backend = assertBackend(appPath)
  const bin = electronBin(appPath)
  fs.mkdirSync(workspace)
  fs.writeFileSync(path.join(workspace, FIXTURE_FILE), FIXTURE_TEXT)
  await smokeHeadlessServices(bin, backend, logFd, path.join(scope, 'headless'), workspace)
  await smokeGui(bin, logFd, logPath, path.join(scope, 'gui'), workspace)

  console.log('[smoke] 打包应用启动与浏览器可达性校验通过 ✓')
} catch (err) {
  console.error('[smoke] 失败：', err instanceof Error ? err.message : err)
  try {
    console.error('--- log ---')
    console.error(fs.readFileSync(logPath, 'utf8').slice(-8000))
  } catch {
    /* ignore */
  }
  process.exitCode = 1
} finally {
  fs.closeSync(logFd)
  fs.rmSync(scope, { recursive: true, force: true, maxRetries: 3 })
}
