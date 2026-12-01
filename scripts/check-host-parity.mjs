#!/usr/bin/env node
/**
 * 闸门：桌面端 = 完整体验基准（对齐 Cursor），Web 必须与桌面同源同语义。
 *
 * 校验：
 *  1. DesktopApi 的每个能力在 Web 侧都有实现（rpcApi ∪ 桌面原生白名单），
 *     不允许「桌面有、Web 没有」的静默缺口。
 *  2. rpcApi 调用的每个 RPC 通道在服务端都有 handler，避免 Web 假成功。
 *  3. 聊天主链路源码不得按宿主分支（同一份代码跑两种壳）。
 *  4. 渲染层 Bridge 事件通道在宿主分支之前安装，且只有一个生产者。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8')
}

let failed = false
function assert(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg)
    failed = true
  } else {
    console.log('ok:', msg)
  }
}

// Electron 入口只能有一处：desktop/ 是唯一被 electron-builder 打包的目录。
for (const legacy of ['main.mjs', 'preload.cjs', 'runtime.mjs']) {
  assert(!fs.existsSync(path.join(root, legacy)), `electron: no duplicate root ${legacy}`)
}
assert(
  fs.existsSync(path.join(root, 'desktop/main.mjs')) &&
    fs.existsSync(path.join(root, 'desktop/preload.cjs')),
  'electron: desktop/ owns the entry and preload',
)

const typeSrc = read('web/src/types/desktop.d.ts')
const implSrc = read('web/src/lib/install-desktop-bridge.ts')

// --- 1. DesktopApi 覆盖 ------------------------------------------------------
const typeStart = typeSrc.indexOf('export type DesktopApi = {')
assert(typeStart >= 0, 'desktop api type exists')
const typeEnd = typeSrc.indexOf('\n};', typeStart)
const typeBody = typeSrc.slice(typeStart, typeEnd)
const desktopKeys = [...new Set([...typeBody.matchAll(/^\s{2}(\w+)\??:/gm)].map((m) => m[1]))]

const implStart = implSrc.indexOf('const desktop: DesktopApi = {')
assert(implStart >= 0, 'rpc adapter object exists')
const implEnd = implSrc.indexOf('\n  };', implStart)
const implBody = implSrc.slice(implStart, implEnd)
const rpcKeys = new Set([...implBody.matchAll(/^\s{4}(\w+)\??:/gm)].map((m) => m[1]))

const nativeMatch = implSrc.match(/ELECTRON_NATIVE_DESKTOP_KEYS\s*=\s*\[([^\]]*)\]/)
const nativeKeys = new Set(
  nativeMatch ? [...nativeMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [],
)

const uncovered = desktopKeys.filter((k) => !rpcKeys.has(k) && !nativeKeys.has(k))
assert(
  uncovered.length === 0,
  uncovered.length
    ? `web rpc adapter missing desktop capabilities: ${uncovered.join(', ')}`
    : `web rpc adapter covers all ${desktopKeys.length} desktop capabilities`,
)

const extra = [...rpcKeys].filter((k) => !desktopKeys.includes(k) && !nativeKeys.has(k))
assert(
  extra.length === 0,
  extra.length ? `rpc adapter exposes undeclared api: ${extra.join(', ')}` : 'rpc adapter exposes no undeclared api',
)

// --- 2. 每个 RPC 通道都有服务端 handler ---------------------------------------
const rpcChannels = [...new Set([...implSrc.matchAll(/\brpc\(\s*"([^"]+)"/g)].map((m) => m[1]))]
const serverDir = path.join(root, 'server')
const serverFiles = []
;(function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'vendor') continue
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) walk(p)
    else if (/\.(mjs|cjs|js)$/.test(ent.name)) serverFiles.push(p)
  }
})(serverDir)
const serverCorpus = serverFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n')
const missingHandlers = rpcChannels.filter(
  (c) => !serverCorpus.includes(`"${c}"`) && !serverCorpus.includes(`'${c}'`),
)
assert(
  missingHandlers.length === 0,
  missingHandlers.length
    ? `rpc channels without server handler: ${missingHandlers.join(', ')}`
    : `all ${rpcChannels.length} rpc channels have server handlers`,
)

// --- 3. 聊天主链路不按宿主分支 ------------------------------------------------
const chatFiles = [
  'web/src/routes/index.tsx',
  'web/src/hooks/use-chat-stream.ts',
  'web/src/hooks/use-agent-tool-stream.ts',
  'web/src/components/global-chat-panel.tsx',
  'web/src/components/chat-messages-pane.tsx',
  'web/src/components/chat-composer-shell.tsx',
  'web/src/contexts/chat-state-context.tsx',
  'web/src/lib/chat-send-helpers.ts',
]
const branched = chatFiles.filter((rel) => /__ELECTRON_DESKTOP__|isElectron/.test(read(rel)))
assert(
  branched.length === 0,
  branched.length
    ? `chat sources must stay host-agnostic: ${branched.join(', ')}`
    : 'chat sources are host-agnostic (one implementation, two shells)',
)

// --- 4. 事件通道：先装后分支、单一生产者 --------------------------------------
const connectIdx = implSrc.indexOf('connectBridgeEvents();')
const electronIdx = implSrc.indexOf('if (window.__ELECTRON_DESKTOP__)')
assert(
  connectIdx >= 0 && electronIdx > connectIdx,
  'bridge event socket is installed before the Electron branch',
)

const producers = []
;(function walkWeb(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) walkWeb(p)
    else if (/\.(ts|tsx)$/.test(ent.name)) {
      const src = fs.readFileSync(p, 'utf8')
      if (/dispatchBridgeEvent\(/.test(src) && !/export function dispatchBridgeEvent/.test(src)) {
        producers.push(path.relative(root, p))
      }
    }
  }
})(path.join(root, 'web/src'))
assert(
  producers.length === 1 && /install-desktop-bridge\.ts$/.test(producers[0]),
  `bridge events have exactly one producer: ${producers.join(', ') || '(none)'}`,
)

if (failed) process.exit(1)
console.log('check-host-parity: PASSED')
