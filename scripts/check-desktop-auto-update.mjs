#!/usr/bin/env node
/**
 * 桌面自动更新闸门：
 * 1) 打包配置包含 electron-updater、updater.mjs 与 GitHub 发布源
 * 2) 主进程只在打包版启用，接入菜单与 IPC
 * 3) preload / 前端能查询状态并触发检查、安装
 * 4) 打包脚本能写出 app-update.yml 并支持 --publish
 * 5) 已有 Developer ID 签名时不得被 ad-hoc 重签覆盖
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let failures = 0

function read(rel) {
  const abs = path.join(ROOT, rel)
  if (!fs.existsSync(abs)) {
    throw new Error(`文件不存在：${rel}`)
  }
  return fs.readFileSync(abs, 'utf8')
}

function assert(condition, message) {
  if (condition) {
    console.log(`  ok  ${message}`)
  } else {
    failures++
    console.error(`  FAIL ${message}`)
  }
}

const desktopPkg = JSON.parse(read('desktop/package.json'))
const updater = read('desktop/updater.mjs')
const main = read('desktop/main.mjs')
const preload = read('desktop/preload.cjs')
const helpRoute = read('web/src/routes/help.tsx')
const viteConfig = read('web/vite.config.ts')
const packScript = read('scripts/pack-desktop.mjs')
const adhocSign = read('scripts/adhoc-sign-desktop-mac.mjs')

console.log('打包配置')
assert(Boolean(desktopPkg.dependencies?.['electron-updater']), 'electron-updater 是运行时依赖')
assert(
  Array.isArray(desktopPkg.build?.files) && desktopPkg.build.files.includes('updater.mjs'),
  'app.asar 包含 updater.mjs',
)
const publishEntry = Array.isArray(desktopPkg.build?.publish)
  ? desktopPkg.build.publish[0]
  : desktopPkg.build?.publish
assert(publishEntry?.provider === 'github', 'build.publish 使用 GitHub provider')
assert(Boolean(publishEntry?.owner && publishEntry?.repo), 'build.publish 声明 owner/repo')
assert(
  publishEntry?.owner === 'wskjatje' &&
    publishEntry?.repo === 'Claude-Orchestrator' &&
    desktopPkg.repository?.url?.includes('wskjatje/Claude-Orchestrator'),
  '发布源与仓库地址一致',
)

console.log('更新器主进程')
assert(updater.includes("app.isPackaged"), '开发模式自动禁用')
assert(updater.includes('autoDownload = true'), '发现更新后自动下载')
assert(updater.includes('autoInstallOnAppQuit = true'), '退出时自动安装')
assert(updater.includes('WORKBENCH_UPDATE_URL'), '支持用环境变量覆盖更新源')
assert(updater.includes('WORKBENCH_DISABLE_AUTO_UPDATE'), '支持显式关闭自动更新')
assert(updater.includes('auto-update.log'), '更新过程写日志')
assert(updater.includes('quitAndInstall'), '支持重启安装')
assert(updater.includes("'updater:check'"), '提供手动检查 IPC')
assert(updater.includes("'updater:get-status'"), '提供状态查询 IPC')
assert(updater.includes("'updater:install'"), '提供安装 IPC')
assert(updater.includes('releasesUrl'), '提供下载页兜底地址')

console.log('主进程接线')
assert(main.includes('initAutoUpdate'), '启动时初始化自动更新')
assert(main.includes('registerAutoUpdateIpc'), '注册更新 IPC')
assert(main.includes('检查更新'), '菜单提供「检查更新…」')
assert(main.includes('Menu.setApplicationMenu(buildApplicationMenu())'), '安装应用菜单')
assert(main.includes('disposeAutoUpdate'), '退出时清理定时器')

console.log('preload 与前端')
assert(preload.includes("'updater:check'"), 'preload 暴露 checkForUpdates')
assert(preload.includes("'updater:status'"), 'preload 订阅 updater:status')
assert(preload.includes('onUpdateStatus'), 'preload 提供状态订阅函数')
assert(helpRoute.includes('checkForUpdates'), '帮助页可触发检查更新')
assert(helpRoute.includes('onUpdateStatus'), '帮助页监听更新状态')
assert(helpRoute.includes('installUpdate'), '帮助页可重启安装已下载更新')
assert(
  helpRoute.includes('VITE_APP_VERSION') && viteConfig.includes('VITE_APP_VERSION'),
  '版本号由 desktop/package.json 注入而非写死',
)

console.log('打包与签名')
assert(packScript.includes('WORKBENCH_PUBLISH'), '打包脚本支持发布开关')
assert(packScript.includes("'--publish'"), '打包脚本识别 --publish')
assert(packScript.includes('writeAppUpdateConfigFile'), '打包脚本生成 app-update.yml')
assert(packScript.includes('app-update.yml'), 'app-update.yml 路径明确')
assert(packScript.includes('updaterCacheDirName'), 'app-update.yml 含 updaterCacheDirName')
assert(
  Array.isArray(desktopPkg.build?.extraResources) &&
    desktopPkg.build.extraResources.some((entry) => entry.to === 'app-update.yml'),
  'app-update.yml 随 extraResources 进包',
)
assert(
  packScript.indexOf('writeAppUpdateConfigFile()') !== -1 &&
    packScript.indexOf('writeAppUpdateConfigFile()') < packScript.indexOf('const builder = spawnSync'),
  '更新配置在 electron-builder 打包前生成（参与签名）',
)
assert(adhocSign.includes('Developer ID Application'), 'Developer ID 签名不会被 ad-hoc 覆盖')

if (failures > 0) {
  console.error(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\nauto-update gate passed')
