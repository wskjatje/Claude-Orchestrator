import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, shell } from 'electron'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import desktopPackage from './package.json' with { type: 'json' }
import { startPackagedRuntime, stopPackagedRuntime } from './runtime.mjs'
import {
  checkForUpdates,
  disposeAutoUpdate,
  initAutoUpdate,
  openReleasesPage,
  registerAutoUpdateIpc,
} from './updater.mjs'
import {
  EmbeddedBrowserManager,
  registerEmbeddedBrowserIpc,
  wireEmbeddedBrowserRelayout,
} from './embedded-browser.mjs'
import {
  connectBrowserBridgeHost,
  setBrowserBridgeHostPort,
} from './browser-bridge-host.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const isDev = !app.isPackaged
const browserHostOnly = process.env.CLAUDE_ORCHESTRATOR_BROWSER_HOST_ONLY === '1'
const APP_DISPLAY_NAME = desktopPackage.productName
const iconPath = path.join(__dirname, 'assets', 'icon.png')
const appIcon = nativeImage.createFromPath(iconPath)

const DEV_WEB_URL = process.env.CLAUDE_ORCHESTRATOR_URL || 'http://127.0.0.1:5188/'
let appShellOrigin = new URL(DEV_WEB_URL).origin
let packagedWebUrl = DEV_WEB_URL
/** 打包版运行时动态选择的端口；preload 通过同步 IPC 取用，避免开发服务占用默认端口 */
let packagedRuntimePorts = null

/** 开发专用：打包版勿静态 import（会拉仓库 server/ 路径） */
async function loadDevBridge() {
  return import('./ensure-dev-bridge.mjs')
}

if (!app.commandLine.hasSwitch('user-data-dir')) {
  // 安装包改名后继续读取旧版的工作区、会话和设置。
  const userData = path.join(app.getPath('appData'), 'Claude Orchestrator')
  mkdirSync(userData, { recursive: true })
  app.setPath('userData', userData)
}
app.setName(APP_DISPLAY_NAME)

const gotSingleInstanceLock = browserHostOnly ? true : app.requestSingleInstanceLock()
if (!browserHostOnly && !gotSingleInstanceLock) {
  app.quit()
} else if (!browserHostOnly) {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
      if (process.platform === 'darwin') {
        app.focus({ steal: true })
      }
    }
  })
}

/** @type {BrowserWindow | null} */
let mainWindow = null
/** @type {EmbeddedBrowserManager | null} */
let embeddedBrowserManager = null

async function resolveWebUrl() {
  if (isDev) {
    const { ensureDevBridge } = await loadDevBridge()
    const bridgeOk = await ensureDevBridge()
    if (!bridgeOk) {
      throw new Error(
        `本机 Bridge 未能在 127.0.0.1:${process.env.WORKBENCH_HTTP_PORT || 18790} 就绪。请运行 npm run desktop。`,
      )
    }
    return DEV_WEB_URL
  }
  const runtime = await startPackagedRuntime()
  packagedWebUrl = runtime.url
  packagedRuntimePorts = runtime.ports
  // 浏览器桥在 ready 时就已启动并会重连：改成动态端口后下一次重连即恢复
  setBrowserBridgeHostPort(runtime.ports.wsPort)
  return runtime.url
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 640,
    title: APP_DISPLAY_NAME,
    icon: appIcon.isEmpty() ? undefined : appIcon,
    backgroundColor: '#0a0a0b',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  /** 窗口最大化/缩放后主动让渲染进程重算内嵌浏览器 bounds（避免需刷新才铺满） */
  wireEmbeddedBrowserRelayout(mainWindow)

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
    mainWindow?.focus()
    if (process.platform === 'darwin') {
      app.focus({ steal: true })
    }
  })

  void resolveWebUrl()
    .then((url) => {
      try {
        appShellOrigin = new URL(url).origin
      } catch {
        /* keep default */
      }
      return mainWindow?.loadURL(url)
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      dialog.showErrorBox(`${APP_DISPLAY_NAME} 无法启动`, `${msg}\n\n若刚更新过安装包，请确认已安装最新版 .dmg。`)
      app.quit()
    })

  if (isDev && process.env.CLAUDE_ORCHESTRATOR_DEVTOOLS === '1') {
    mainWindow.webContents.openDevTools({ mode: 'detach' })
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event, url) => {
    try {
      const parsed = new URL(url)
      const pathName = parsed.pathname
      if (pathName === '/api/workbench-browser/proxy' || pathName === '/workbench-browser/proxy') {
        event.preventDefault()
        return
      }
      if (parsed.origin !== appShellOrigin) {
        event.preventDefault()
        void shell.openExternal(url)
      }
    } catch {
      /* ignore malformed URL */
    }
  })

  const recoverAppShellFromProxyUrl = (url) => {
    try {
      const parsed = new URL(url)
      const pathName = parsed.pathname
      if (pathName !== '/api/workbench-browser/proxy' && pathName !== '/workbench-browser/proxy') return
      void mainWindow?.loadURL(packagedWebUrl || DEV_WEB_URL)
    } catch {
      /* ignore malformed URL */
    }
  }

  mainWindow.webContents.on('did-navigate', (_event, url) => {
    recoverAppShellFromProxyUrl(url)
  })
  mainWindow.webContents.on('did-navigate-in-page', (_event, url) => {
    recoverAppShellFromProxyUrl(url)
  })

  mainWindow.on('closed', () => {
    // 窗体销毁时清掉贴在该窗上的 BrowserView；IPC 句柄仍保留（进程级只注册一次）
    embeddedBrowserManager?.destroyAll()
    mainWindow = null
  })
}

/**
 * 应用菜单：保留系统标准分组，只补一个「检查更新…」入口。
 * 自动更新本身在后台运行，这里用于让用户主动触发和确认当前版本。
 */
function buildApplicationMenu() {
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const template = []
  if (process.platform === 'darwin') template.push({ role: 'appMenu' })
  template.push(
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        {
          label: '检查更新…',
          click: () => {
            void checkForUpdates({ manual: true })
          },
        },
        {
          label: '打开下载页',
          click: () => {
            void openReleasesPage()
          },
        },
        { type: 'separator' },
        { role: 'about' },
      ],
    },
  )
  return Menu.buildFromTemplate(template)
}

function startBrowserHostMode() {
  embeddedBrowserManager = new EmbeddedBrowserManager(() => null)
  connectBrowserBridgeHost(embeddedBrowserManager)
  if (process.platform === 'darwin' && app.dock) {
    app.dock.hide()
  }
}

// preload 在文档加载时同步取端口：打包版运行时使用动态端口（避开 dev 服务占用）
ipcMain.on('workbench:runtime-ports', (event) => {
  event.returnValue = packagedRuntimePorts
})

// 自动更新 IPC 与窗口同等生命周期：注册一次，渲染进程随时可查询/触发
registerAutoUpdateIpc()

ipcMain.handle('dialog:chooseReferenceFiles', async (_event, opts = {}) => {
  const win = BrowserWindow.getFocusedWindow() || mainWindow
  const properties = ['openFile']
  if (opts.multiple) properties.push('multiSelections')
  const filters = opts.onlyImages
    ? [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] }]
    : undefined
  const result = await dialog.showOpenDialog(win, {
    title: opts.title || '选择引用文件',
    properties,
    filters,
  })
  return { canceled: result.canceled, filePaths: result.filePaths }
})

app.on('before-quit', () => {
  disposeAutoUpdate()
  embeddedBrowserManager?.destroyAll()
  if (isDev && !browserHostOnly) {
    void loadDevBridge()
      .then(({ stopDevBridge }) => stopDevBridge())
      .catch(() => {})
  }
  if (!isDev && !browserHostOnly) stopPackagedRuntime()
})

if (gotSingleInstanceLock) {
  app.whenReady().then(() => {
    if (browserHostOnly) {
      startBrowserHostMode()
      return
    }
    if (process.platform === 'darwin' && app.dock && !appIcon.isEmpty()) {
      app.dock.setIcon(appIcon)
    }
    // IPC / Bridge 主机：进程生命周期只注册一次。macOS 关窗后 activate 会再建窗，
    // 若放在 createWindow 内会二次 ipcMain.handle → Uncaught Exception。
    embeddedBrowserManager = registerEmbeddedBrowserIpc(() => mainWindow)
    connectBrowserBridgeHost(embeddedBrowserManager)
    Menu.setApplicationMenu(buildApplicationMenu())
    createWindow()
    // 打包版在后台自动检查更新；窗口就绪后再启动，避免抢启动资源
    initAutoUpdate({ getWindow: () => mainWindow })

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (browserHostOnly) {
      app.quit()
      return
    }
    if (process.platform !== 'darwin') app.quit()
  })
}
