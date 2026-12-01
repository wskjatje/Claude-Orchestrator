/**
 * 打包版运行时：随 Electron 启动 Bridge + 静态 UI，无需 npm run desktop
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { app } from 'electron'
import {
  getWorkbenchHttpPort,
  getWorkbenchUiPort,
  getWorkbenchWsPort,
} from './bridge-constants.mjs'
import { buildAugmentedPath, resolvePackagedPath } from './shell-env.mjs'

/** @type {import('node:child_process').ChildProcess[]} */
const children = []
let started = false
let stopping = false
let bridgeProcess = null
let bridgeRestartTimer = null
/** @type {{ httpPort: number, uiPort: number, wsPort: number } | null} */
let activePorts = null
/**
 * GUI 启动时 launchd 的 PATH 很短，子进程（MCP、CLI、终端）会找不到 node。
 * 启动前解析一次登录 shell 的 PATH，之后所有后端子进程共用。
 * @type {string}
 */
let backendPath = ''

function getPackagedBackendPaths() {
  const resources = process.resourcesPath
  return {
    serverDir: path.join(resources, 'backend', 'server'),
    webDist: path.join(resources, 'backend', 'web-dist'),
    nodeModules: path.join(resources, 'backend', 'node_modules'),
    vendorCad: path.join(resources, 'backend', 'server', 'vendor', 'cad', 'node_modules'),
  }
}

function ensureUserProjectRoot() {
  const userData = app.getPath('userData')
  const projectRoot = path.join(userData, 'project')
  fs.mkdirSync(projectRoot, { recursive: true })
  fs.mkdirSync(path.join(userData, '.claudecode'), { recursive: true })
  return { userData, projectRoot }
}

async function waitUrl(url, attempts = 120, ms = 250) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url)
      if (res.ok) return true
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, ms))
  }
  return false
}

/** @type {string[]} */
let bridgeLogTail = []

function spawnBackendNode(scriptAbs, envExtra = {}) {
  const paths = getPackagedBackendPaths()
  const { userData, projectRoot } = ensureUserProjectRoot()
  const nodePath = [paths.nodeModules, paths.vendorCad].filter((p) => fs.existsSync(p)).join(path.delimiter)

  const child = spawn(process.execPath, [scriptAbs], {
    env: {
      ...process.env,
      PATH: backendPath || buildAugmentedPath(process.env.PATH || ''),
      ELECTRON_RUN_AS_NODE: '1',
      NODE_PATH: nodePath,
      CLAUDE_ORCHESTRATOR_USER_DATA: userData,
      CLAUDE_ORCHESTRATOR_PROJECT_ROOT: projectRoot,
      MCP_STARTUP_HEALTH: 'delayed',
      ...envExtra,
    },
    cwd: paths.serverDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const appendLog = (buf) => {
    const text = String(buf)
    process.stderr.write(text)
    for (const line of text.split('\n')) {
      const t = line.trim()
      if (!t || t.length > 800) continue
      bridgeLogTail.push(t)
      if (bridgeLogTail.length > 48) bridgeLogTail.shift()
    }
  }

  child.stdout?.on('data', appendLog)
  child.stderr?.on('data', appendLog)

  children.push(child)
  return child
}

/** 端口空闲检测：打包版与 dev 服务同端口会互相抢占 */
function canListen(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true))
    })
  })
}

/** @returns {Promise<number>} 系统分配的空闲端口 */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error('没有可用端口'))))
    })
  })
}

/**
 * 端口被占用时先顺延几个固定候选（保证多次启动端口稳定，localStorage 不会因
 * origin 变化而丢），顺延区间都不可用再取系统空闲端口。
 * @param {number} preferred
 * @param {Set<number>} taken
 * @returns {Promise<number>}
 */
async function pickPort(preferred, taken) {
  for (let port = preferred; port < Math.min(preferred + 20, 65536); port++) {
    if (taken.has(port)) continue
    if (await canListen(port)) return port
  }
  let port = await freePort()
  while (taken.has(port)) port = await freePort()
  return port
}

/**
 * 打包版不能复用 dev 的默认端口（UI 5188 / Bridge 18790 / WS 18789）：
 * 开发服务没关时会让自己的 Bridge/UI 启动失败。优先环境变量与默认值，
 * 被占用则顺延或换空闲端口，并把最终端口同时下发给 Bridge、UI 服务和渲染进程。
 * @returns {Promise<{ httpPort: number, uiPort: number, wsPort: number }>}
 */
async function resolveRuntimePorts() {
  const preferred = {
    httpPort: getWorkbenchHttpPort(),
    uiPort: getWorkbenchUiPort(),
    wsPort: getWorkbenchWsPort(),
  }
  const taken = new Set()
  const ports = { httpPort: 0, uiPort: 0, wsPort: 0 }
  for (const key of ['httpPort', 'uiPort', 'wsPort']) {
    const port = await pickPort(preferred[key], taken)
    taken.add(port)
    ports[key] = port
  }
  return ports
}

function spawnSupervisedBridge(paths, ports) {
  const child = spawnBackendNode(path.join(paths.serverDir, 'index.mjs'), {
    WORKBENCH_HTTP_PORT: String(ports.httpPort),
    WORKBENCH_UI_PORT: String(ports.uiPort),
    WORKBENCH_WS_PORT: String(ports.wsPort),
  })
  bridgeProcess = child
  child.once('exit', (code, signal) => {
    if (bridgeProcess !== child) return
    bridgeProcess = null
    if (stopping) return
    const why = signal || code
    console.warn(`[runtime] Bridge 进程退出 (${why})，将重启并恢复未完成任务`)
    bridgeRestartTimer = setTimeout(() => {
      bridgeRestartTimer = null
      if (!stopping) spawnSupervisedBridge(paths, ports)
    }, 1000)
  })
  return child
}

export async function startPackagedRuntime() {
  if (started && activePorts) {
    return { url: `http://127.0.0.1:${activePorts.uiPort}/`, ports: activePorts }
  }
  stopping = false
  const paths = getPackagedBackendPaths()
  if (!fs.existsSync(path.join(paths.serverDir, 'index.mjs'))) {
    throw new Error(`打包后端缺失：${paths.serverDir}`)
  }
  if (!fs.existsSync(path.join(paths.webDist, 'index.html'))) {
    throw new Error(`打包前端缺失：${paths.webDist}`)
  }

  // 必须在任何子进程启动前完成：MCP / CLI / 终端都继承这份 PATH
  backendPath = await resolvePackagedPath()
  const ports = await resolveRuntimePorts()
  activePorts = ports
  const uiBase = `http://127.0.0.1:${ports.uiPort}/`

  spawnSupervisedBridge(paths, ports)

  // UI 服务只依赖端口与静态目录，不依赖 Bridge 就绪；与 Bridge 健康检查并行启动，
  // 避免 SSR 包加载与 Bridge 冷启动串行叠加（失败时由 stopPackagedRuntime 一并回收）。
  spawnBackendNode(path.join(paths.serverDir, 'packaged-ui-server.mjs'), {
    WEB_STATIC_DIR: paths.webDist,
    WORKBENCH_UI_PORT: String(ports.uiPort),
    WORKBENCH_HTTP_PORT: String(ports.httpPort),
    WORKBENCH_WS_PORT: String(ports.wsPort),
  })

  const [bridgeOk, uiOk] = await Promise.all([
    waitUrl(`http://127.0.0.1:${ports.httpPort}/health`),
    waitUrl(uiBase),
  ])
  if (!bridgeOk) {
    stopPackagedRuntime()
    const hint = bridgeLogTail.join('\n')
    const nativeMismatch =
      /NODE_MODULE_VERSION|ERR_DLOPEN_FAILED|was compiled against a different Node\.js version|better-sqlite3/i.test(
        hint,
      )
    const tail = bridgeLogTail[bridgeLogTail.length - 1] || ''
    throw new Error(
      nativeMismatch
        ? '本机服务组件与当前应用版本不匹配（数据库 native 模块 ABI 错误），请在本机重新执行 npm run desktop:pack 生成并安装最新 .dmg。'
        : `本机服务未能启动（端口 ${ports.httpPort}）${tail ? `：${tail}` : ''}。请退出后重试；若仍失败请重新安装应用。`,
    )
  }
  if (!uiOk) {
    stopPackagedRuntime()
    throw new Error(`界面服务未能启动（端口 ${ports.uiPort}），请退出应用后重试。`)
  }

  started = true
  return { url: uiBase, ports }
}

export function stopPackagedRuntime() {
  stopping = true
  started = false
  if (bridgeRestartTimer) {
    clearTimeout(bridgeRestartTimer)
    bridgeRestartTimer = null
  }
  bridgeProcess = null
  for (const c of children) {
    try {
      c.kill('SIGTERM')
    } catch {
      /* ignore */
    }
  }
  children.length = 0
  activePorts = null
}

/** 打包版运行时实际监听的端口（主进程用于同步给 preload / 浏览器桥） */
export function getPackagedRuntimePorts() {
  return activePorts
}
