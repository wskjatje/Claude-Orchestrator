/**
 * 桌面应用自动更新（electron-updater）
 *
 * 只在打包版启用；开发模式、浏览器宿主模式、显式关闭时保持 disabled。
 * 流程：启动后延迟检查 → 后台自动下载 → 下载完成提示重启安装；
 * 菜单/界面手动检查会给出「已是最新 / 检查失败」的明确反馈。
 *
 * 发布源默认来自 desktop/package.json 的 build.publish（GitHub Releases）；
 * 可用 WORKBENCH_UPDATE_URL 覆盖为任意 generic 静态源（无需重新打包即可切换）。
 */
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)

/** @typedef {'disabled'|'idle'|'checking'|'available'|'downloading'|'downloaded'|'up-to-date'|'error'} UpdateState */

/**
 * @typedef {object} UpdateStatus
 * @property {UpdateState} state
 * @property {string} currentVersion
 * @property {string} [version]         可用/已下载的目标版本
 * @property {{ percent: number, transferred: number, total: number, bytesPerSecond: number }} [progress]
 * @property {string} [error]
 * @property {number} [checkedAt]
 * @property {boolean} [manual]
 * @property {string} [disabledReason]
 * @property {string} [releasesUrl]
 */

const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const DEFAULT_STARTUP_DELAY_MS = 30 * 1000
const CHECK_TIMEOUT_MS = 90 * 1000
const LOG_MAX_BYTES = 512 * 1024

/** @type {import('electron-updater').AppUpdater | null} */
let updater = null
/** @type {UpdateStatus} */
let status = {
  state: 'disabled',
  currentVersion: app.getVersion(),
}
/** @type {NodeJS.Timeout | null} */
let intervalTimer = null
/** @type {NodeJS.Timeout | null} */
let startupTimer = null
let initialized = false
let checking = false
/** 一旦尝试自动安装失败，就改为提示手动下载（签名/权限限制时的兜底） */
let installAttempted = false
let manualFallbackShown = false
/** 下载进度会高频刷新状态，下载页地址只解析一次 */
let releasesUrlCache = null
let releasesUrlResolved = false
/** @type {(() => BrowserWindow | null) | null} */
let getWindowFn = null

function nowIso() {
  return new Date().toISOString()
}

function updaterLogPath() {
  return path.join(app.getPath('userData'), 'logs', 'auto-update.log')
}

function log(level, message) {
  const line = `[${nowIso()}] ${level} ${message}`
  const target = level === 'error' ? console.error : console.log
  target('[auto-update]', message)
  try {
    const file = updaterLogPath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0
    if (size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`)
    fs.appendFileSync(file, `${line}\n`)
  } catch {
    /* 日志失败不影响更新流程 */
  }
}

/** electron-updater 需要一个 { info, warn, error, debug } 形状的 logger */
const fileLogger = {
  info: (msg) => log('info', String(msg)),
  warn: (msg) => log('warn', String(msg)),
  error: (msg) => log('error', String(msg)),
  debug: (msg) => log('debug', String(msg)),
}

function readAppPackage() {
  try {
    const raw = fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function releasesUrl() {
  if (releasesUrlResolved) return releasesUrlCache
  const pkg = readAppPackage()
  const repo = pkg?.repository
  const url = typeof repo === 'string' ? repo : repo?.url
  if (typeof url !== 'string' || !url) return undefined
  const web = url
    .replace(/^git\+/, '')
    .replace(/\.git$/, '')
    .replace(/^git@github\.com:/, 'https://github.com/')
  if (!/^https?:\/\//.test(web)) return undefined
  releasesUrlCache = `${web}/releases/latest`
  releasesUrlResolved = true
  return releasesUrlCache
}

function appUpdateConfigPath() {
  return path.join(process.resourcesPath, 'app-update.yml')
}

function readNumberEnv(name, fallback) {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function publishStatus(patch = {}) {
  status = { ...status, ...patch, currentVersion: app.getVersion(), releasesUrl: releasesUrl() }
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      win.webContents.send('updater:status', status)
    } catch {
      /* 窗口销毁中 */
    }
  }
  return status
}

export function getUpdateStatus() {
  return { ...status }
}

/** 更新器是否可用（打包版 + 有发布配置），供菜单/界面判断 */
export function isUpdateSupported() {
  return Boolean(updater)
}

/**
 * 初始化自动更新。可重复调用；只有第一次会真正生效。
 * @param {{ getWindow?: () => BrowserWindow | null }} [options]
 */
export function initAutoUpdate(options = {}) {
  getWindowFn = options.getWindow || null
  if (initialized) return getUpdateStatus()
  initialized = true

  const disabledReason = (() => {
    if (!app.isPackaged) return 'dev'
    if (process.env.WORKBENCH_DISABLE_AUTO_UPDATE === '1') return 'disabled-by-env'
    // app-update.yml 同时提供缓存目录名；即使覆盖更新源也需要它存在
    if (!fs.existsSync(appUpdateConfigPath())) return 'not-configured'
    return ''
  })()

  if (disabledReason) {
    log('info', `自动更新未启用：${disabledReason}`)
    publishStatus({ state: 'disabled', disabledReason })
    return getUpdateStatus()
  }

  const electronUpdater = (() => {
    try {
      // electron-updater 是 CJS；用 createRequire 加载可避开 ESM 具名导出差异
      return require('electron-updater')
    } catch (err) {
      log('error', `加载 electron-updater 失败：${err?.message || err}`)
      return null
    }
  })()

  if (!electronUpdater?.autoUpdater) {
    publishStatus({ state: 'disabled', disabledReason: 'updater-unavailable' })
    return getUpdateStatus()
  }

  updater = electronUpdater.autoUpdater
  updater.logger = fileLogger
  updater.autoDownload = true
  updater.autoInstallOnAppQuit = true
  updater.allowDowngrade = false
  if (process.env.WORKBENCH_UPDATE_CHANNEL) {
    updater.channel = process.env.WORKBENCH_UPDATE_CHANNEL
  }
  if (process.env.WORKBENCH_UPDATE_ALLOW_PRERELEASE === '1') {
    updater.allowPrerelease = true
  }
  if (process.env.WORKBENCH_UPDATE_URL) {
    updater.setFeedURL({ provider: 'generic', url: process.env.WORKBENCH_UPDATE_URL })
  }

  updater.on('checking-for-update', () => {
    log('info', '开始检查更新')
    publishStatus({ state: 'checking', checkedAt: Date.now() })
  })
  updater.on('update-available', (info) => {
    log('info', `发现新版本 ${info?.version}`)
    publishStatus({ state: 'available', version: info?.version })
  })
  updater.on('update-not-available', (info) => {
    log('info', `已是最新版本（远端 ${info?.version}）`)
    publishStatus({ state: 'up-to-date', checkedAt: Date.now() })
  })
  updater.on('download-progress', (progress) => {
    publishStatus({
      state: 'downloading',
      progress: {
        percent: Number(progress?.percent) || 0,
        transferred: Number(progress?.transferred) || 0,
        total: Number(progress?.total) || 0,
        bytesPerSecond: Number(progress?.bytesPerSecond) || 0,
      },
    })
  })
  updater.on('update-downloaded', (info) => {
    log('info', `新版本 ${info?.version} 下载完成`)
    publishStatus({ state: 'downloaded', version: info?.version })
    void promptRestart(info)
  })
  updater.on('error', (err) => {
    const message = err instanceof Error ? err.message : String(err)
    log('error', `更新失败：${message}`)
    publishStatus({ state: 'error', error: message })
    if (installAttempted) void promptManualFallback(message)
  })

  publishStatus({ state: 'idle' })

  const delay = readNumberEnv('WORKBENCH_UPDATE_STARTUP_DELAY_MS', DEFAULT_STARTUP_DELAY_MS)
  const interval = readNumberEnv('WORKBENCH_UPDATE_INTERVAL_MS', DEFAULT_CHECK_INTERVAL_MS)

  startupTimer = setTimeout(() => {
    startupTimer = null
    void checkForUpdates({ manual: false })
  }, delay)
  startupTimer.unref?.()

  intervalTimer = setInterval(() => {
    void checkForUpdates({ manual: false })
  }, interval)
  intervalTimer.unref?.()

  return getUpdateStatus()
}

/** 重启安装提示：下载完成后由主进程负责交互，避免依赖前端是否已渲染 */
async function promptRestart(info) {
  const version = info?.version ? ` v${info.version}` : ''
  const parent = getWindowFn?.() || null
  const options = {
    type: 'info',
    title: '更新已就绪',
    message: `新版本${version}已下载完成`,
    detail: '重启应用后完成安装。选择「稍后」不会打断当前任务，退出应用时会自动安装。',
    buttons: ['立即重启并安装', '稍后'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  }
  try {
    const result = parent
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options)
    if (result.response === 0) quitAndInstall()
  } catch (err) {
    log('warn', `显示更新提示失败：${err?.message || err}`)
  }
}

/**
 * 检查更新。
 * @param {{ manual?: boolean }} [options]
 * @returns {Promise<UpdateStatus>}
 */
export async function checkForUpdates(options = {}) {
  const manual = options.manual === true
  if (!updater) {
    const current = getUpdateStatus()
    if (manual) {
      await showManualDisabled(current)
    }
    return current
  }
  if (checking) return getUpdateStatus()

  checking = true
  publishStatus({ state: 'checking', checkedAt: Date.now(), error: undefined, manual })
  try {
    const result = await withTimeout(updater.checkForUpdates(), CHECK_TIMEOUT_MS, '检查更新超时')
    const remoteVersion = result?.updateInfo?.version
    // checkForUpdates 在无更新时可能返回 null 或 updateInfo.version 等于当前版本
    if (!remoteVersion || remoteVersion === app.getVersion()) {
      publishStatus({ state: 'up-to-date', checkedAt: Date.now(), manual })
      if (manual) {
        await showMessage({
          type: 'info',
          title: '检查更新',
          message: `当前已是最新版本（v${app.getVersion()}）`,
        })
      }
    }
    // 有更新时由 update-available / download-progress 事件推进状态
    return getUpdateStatus()
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log('error', `检查更新失败：${message}`)
    publishStatus({ state: 'error', error: message, manual })
    if (manual) {
      await showManualError(message)
    }
    return getUpdateStatus()
  } finally {
    checking = false
  }
}

function withTimeout(promise, ms, message) {
  let timer = null
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

async function showMessage(options) {
  const parent = getWindowFn?.() || null
  try {
    return parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
  } catch {
    return null
  }
}

async function showManualDisabled(current) {
  const reasonText =
    current.disabledReason === 'dev'
      ? '开发模式下不检查更新。'
      : current.disabledReason === 'not-configured'
        ? '当前安装包没有配置更新源。'
        : '自动更新已在当前环境关闭。'
  await showMessage({ type: 'info', title: '检查更新', message: '无法检查更新', detail: reasonText })
}

async function showManualError(message) {
  const actions = ['确定']
  const url = releasesUrl()
  if (url) actions.push('打开下载页')
  const result = await showMessage({
    type: 'error',
    title: '检查更新失败',
    message: '无法连接到更新服务',
    detail: `${message}\n\n可稍后重试，或手动下载最新安装包。`,
    buttons: actions,
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  })
  if (result?.response === 1 && url) void shell.openExternal(url)
}

/**
 * 自动安装失败时的兜底：说明原因并提供手动下载入口（常见于未使用 Developer ID 签名）。
 * 同一会话只提示一次，避免更新器事件反复触发弹窗。
 */
async function promptManualFallback(message) {
  if (manualFallbackShown) return
  manualFallbackShown = true
  const url = releasesUrl()
  if (!url) return
  const result = await showMessage({
    type: 'warning',
    title: '自动安装未完成',
    message: '新版本已下载，但无法自动替换当前应用',
    detail: `${message}\n\n通常是因为应用未使用开发者证书签名。可前往下载页手动安装最新版本。`,
    buttons: ['打开下载页', '稍后'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  })
  if (result?.response === 0) void shell.openExternal(url)
}

/** 退出并安装已下载的更新 */
export function quitAndInstall() {
  installAttempted = true
  if (!updater) return false
  try {
    updater.quitAndInstall(false, true)
    return true
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log('error', `安装更新失败：${message}`)
    publishStatus({ state: 'error', error: message })
    void showManualError(message)
    return false
  }
}

/** 打开最新版本下载页（安装失败或不支持自动安装时的兜底） */
export async function openReleasesPage() {
  const url = releasesUrl()
  if (!url) return false
  await shell.openExternal(url)
  return true
}

let ipcRegistered = false

/** 注册渲染进程 IPC；进程级只注册一次 */
export function registerAutoUpdateIpc() {
  if (ipcRegistered) return
  ipcRegistered = true
  ipcMain.handle('updater:check', (_event, options = {}) =>
    checkForUpdates({ manual: options?.manual !== false }),
  )
  ipcMain.handle('updater:get-status', () => getUpdateStatus())
  ipcMain.handle('updater:install', () => ({ ok: quitAndInstall() }))
  ipcMain.handle('updater:open-releases', () => openReleasesPage())
}

/** 应用退出时清理定时器 */
export function disposeAutoUpdate() {
  if (startupTimer) clearTimeout(startupTimer)
  if (intervalTimer) clearInterval(intervalTimer)
  startupTimer = null
  intervalTimer = null
}
