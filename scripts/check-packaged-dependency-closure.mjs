#!/usr/bin/env node
/**
 * 打包依赖闭包闸门：
 * 1) 进 asar 的桌面代码，运行时用到的每个 npm 包都必须在 dependencies 里
 *    （devDependencies 不会被打包，require 会在用户机器上失败）；
 * 2) 后端子进程需要的 node_modules（ws / node-pty / node-addon-api）由
 *    extraResources 复制到 backend/node_modules；
 * 3) 打包 UI 目录 web-dist 与后端 server 在同一布局；
 * 4) asar 内的桌面代码不得引用 ../server/ 等仓库路径。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DESKTOP = path.join(ROOT, 'desktop')
const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'))

const files = Array.isArray(pkg.build?.files) ? pkg.build.files : []
const runtimeDeps = Object.keys(pkg.dependencies || {})

// 1) asar 内每个运行时 require/import 的裸包都必须声明为 dependency
const scriptFiles = files.filter((rel) => /\.(?:mjs|cjs|js)$/.test(rel))
assert.ok(scriptFiles.length > 0, 'build.files 缺少桌面脚本')
const used = new Map()
for (const rel of scriptFiles) {
  const abs = path.join(DESKTOP, rel)
  if (!fs.existsSync(abs)) continue
  const text = fs.readFileSync(abs, 'utf8')
  const re = /(?:require\s*\(\s*|from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g
  for (const match of text.matchAll(re)) {
    const spec = match[1]
    if (!spec || spec.startsWith('.') || spec.startsWith('/')) continue
    if (spec.startsWith('node:')) continue
    if (spec === 'electron') continue
    const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
    if (!used.has(name)) used.set(name, rel)
  }
}
for (const [name, rel] of used) {
  assert.ok(
    runtimeDeps.includes(name),
    `${rel} 依赖 "${name}"，但 desktop/package.json dependencies 未声明（不会被打进 asar）`,
  )
}
assert.ok(runtimeDeps.includes('ws'), '主进程 browser-bridge-host 需要 ws 依赖')
assert.ok(runtimeDeps.includes('electron-updater'), '主进程 updater 需要 electron-updater 依赖')

// 2) 后端子进程的 node_modules 布局
const extra = Array.isArray(pkg.build?.extraResources) ? pkg.build.extraResources : []
const extraTos = new Set(extra.map((entry) => entry.to))
for (const need of ['backend/server', 'backend/shared', 'backend/web-dist']) {
  assert.ok(extraTos.has(need), `extraResources 缺少 ${need}`)
}
assert.ok(
  extraTos.has('backend/docs/claude-orchestrator'),
  'extraResources 缺少 backend/docs/claude-orchestrator（打包版提交说明需要前端应用目录）',
)
for (const mod of ['ws', 'node-pty', 'node-addon-api']) {
  assert.ok(extraTos.has(`backend/node_modules/${mod}`), `extraResources 缺少 backend/node_modules/${mod}`)
}
assert.ok(
  extra.some((entry) => entry.from === '../web/dist-electron' && entry.to === 'backend/web-dist'),
  '打包 UI 必须来自 web/dist-electron',
)

// 3) asar 内不得依赖仓库相对路径
for (const rel of scriptFiles) {
  const abs = path.join(DESKTOP, rel)
  if (!fs.existsSync(abs)) continue
  const text = fs.readFileSync(abs, 'utf8')
  assert.doesNotMatch(
    text,
    /(?:from\s*|require\s*\(\s*|import\s*\(\s*)['"]\.\.\/(?:server|shared|web)\//,
    `${rel} 引用了仓库目录（打包进 asar 后不存在）`,
  )
}

// 4) 打包 UI 服务能定位两种布局
const uiServer = fs.readFileSync(path.join(ROOT, 'server/packaged-ui-server.mjs'), 'utf8')
assert.match(uiServer, /'web-dist'/, '打包 UI 服务需识别 Resources/backend/web-dist')
assert.match(uiServer, /'web', 'dist-electron'/, '打包 UI 服务需保留仓库开发布局')

console.log('check-packaged-dependency-closure: ok')
