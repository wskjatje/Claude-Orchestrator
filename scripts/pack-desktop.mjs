#!/usr/bin/env node
/**
 * 构建工作台可安装包（macOS .dmg / .app）
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WEB_DIST = path.join(ROOT, 'web', 'dist-electron')
const DESKTOP = path.join(ROOT, 'desktop')

function run(cmd, args, opts = {}) {
  console.log(`\n> ${cmd} ${args.join(' ')}\n`)
  const env = { ...process.env, ...opts.env }
  // 污染环境会导致打包后的 Electron 以「纯 Node」启动、立刻退出
  delete env.ELECTRON_RUN_AS_NODE
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd || ROOT,
    stdio: 'inherit',
    env,
  })
  if (r.status !== 0) {
    process.exit(r.status ?? 1)
  }
}

function rmrf(...segments) {
  const dir = path.join(...segments)
  if (!fs.existsSync(dir)) return
  console.log(`\n> 清理：${path.relative(ROOT, dir)}`)
  // 先试 Node；ENOTEMPTY（被占用/残留句柄）时回退 /bin/rm
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch (err) {
    console.warn(`[pack] fs.rmSync 失败，回退 /bin/rm：${err instanceof Error ? err.message : err}`)
    const r = spawnSync('/bin/rm', ['-rf', dir], { stdio: 'inherit' })
    if (r.status !== 0 && fs.existsSync(dir)) {
      throw err
    }
  }
}

/**
 * --publish / WORKBENCH_PUBLISH=1：把 zip + latest-mac.yml 上传到 GitHub Releases，
 * 供 electron-updater 自动更新。需要 GH_TOKEN 且已签名（macOS 自动安装要求 Developer ID）。
 */
const shouldPublish = process.argv.includes('--publish') || process.env.WORKBENCH_PUBLISH === '1'
const desktopPackage = JSON.parse(fs.readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'))
const { productName, version: desktopVersion } = desktopPackage
const appFilename = `${productName}.app`

/**
 * 生成 desktop/app-update.yml，由 extraResources 打进 Resources 根目录。
 * 必须在 electron-builder 开始打包前生成：文件要参与签名，打包后再写会使
 * Developer ID 签名失效。
 */
function writeAppUpdateConfigFile() {
  const pkg = desktopPackage
  const publish = Array.isArray(pkg.build?.publish) ? pkg.build.publish[0] : pkg.build?.publish
  if (!publish?.provider) {
    console.warn('\n! build.publish 未配置，跳过 app-update.yml\n')
    return false
  }
  const lines = [
    `provider: ${publish.provider}`,
    ...(publish.owner ? [`owner: ${publish.owner}`] : []),
    ...(publish.repo ? [`repo: ${publish.repo}`] : []),
    ...(publish.url ? [`url: ${publish.url}`] : []),
    `releaseType: ${publish.releaseType || 'release'}`,
    `updaterCacheDirName: ${String(pkg.name || '').toLowerCase()}-updater`,
  ]
  fs.writeFileSync(path.join(DESKTOP, 'app-update.yml'), `${lines.join('\n')}\n`)
  console.log('\n> 已生成 desktop/app-update.yml（自动更新源，随 extraResources 进包）\n')
  return true
}

console.log(`=== ${productName} · 打包 ===`)

// 1. 清理上次构建产物，确保用最新代码打包
rmrf(ROOT, 'web', 'dist-electron')
rmrf(ROOT, 'web', '.tanstack')
rmrf(DESKTOP, 'release')
rmrf(DESKTOP, 'out')

run('npm', ['run', 'vendor:install'])
run('npm', ['run', 'web:build'])

// 2. 预渲染 SSR HTML 作为 SPA 入口（TanStack Start 无独立 SPA 入口）
console.log('\n> 预渲染 SSR SPA 入口…\n')
run('node', ['scripts/prerender-spa-entry.mjs'])

if (!fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
  console.error(`\n错误：未找到 ${WEB_DIST}/index.html，请先修复 web 构建。\n`)
  process.exit(1)
}

run('npm', ['run', 'desktop:install'])
run('node', ['scripts/rebuild-native-for-electron.mjs'])

// asar 内不能 import ../server/：打包前把桥接常量同步进 desktop/
{
  const src = path.join(ROOT, 'server', 'bridge-constants.mjs')
  const dest = path.join(DESKTOP, 'bridge-constants.mjs')
  const body = fs.readFileSync(src, 'utf8')
  const banner =
    '/**\n' +
    ' * 由 scripts/pack-desktop.mjs 从 server/bridge-constants.mjs 同步。\n' +
    ' * 必须放在 desktop/：打包进 app.asar 后无法再 import ../server/。\n' +
    ' */\n'
  const stripped = body.replace(/^\/\*\*[\s\S]*?\*\/\s*/, '')
  fs.writeFileSync(dest, banner + stripped)
  console.log('\n> 已同步 desktop/bridge-constants.mjs ← server/bridge-constants.mjs\n')
}

// 更新配置必须在打包前就位（extraResources 复制进 Resources，参与签名）
writeAppUpdateConfigFile()

// macOS：先打 dir（.app），避免 hdiutil/dmg 失败导致整包中断；zip/dmg 另补
const builderArgs = process.platform === 'darwin'
  ? ['--mac', 'dir']
  : process.platform === 'win32'
    ? ['--win']
    : ['--linux']
console.log('\n> electron-builder', builderArgs.join(' '), '(desktop/)\n')
const builder = spawnSync(
  process.platform === 'win32' ? 'npx.cmd' : 'npx',
  ['electron-builder', ...builderArgs],
  { cwd: DESKTOP, stdio: 'inherit', env: process.env },
)
if (builder.status !== 0) {
  process.exit(builder.status ?? 1)
}
if (process.platform === 'darwin') {
  const archDir = process.arch === 'arm64' ? 'mac-arm64' : 'mac'
  const appPath = path.join(DESKTOP, 'release', archDir, appFilename)

  run('node', ['scripts/verify-packaged-native.mjs'])
  const packagedUpdateConfig = path.join(appPath, 'Contents', 'Resources', 'app-update.yml')
  if (fs.existsSync(appPath) && !fs.existsSync(packagedUpdateConfig)) {
    console.warn('\n! 包内缺少 app-update.yml，自动更新将不可用\n')
  }
  run('node', ['scripts/adhoc-sign-desktop-mac.mjs'])
  // 启动冒烟：Bridge + UI 必须可访问，否则视为打包失败
  run('node', ['scripts/smoke-packaged-app.mjs'])

  // dmg 用签名后的 .app 生成，避免分发出未签名、无更新配置的旧包
  const dmg = spawnSync(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['electron-builder', '--mac', 'dmg', '--prepackaged', path.join('release', archDir)],
    { cwd: DESKTOP, stdio: 'inherit', env: process.env },
  )
  if (dmg.status !== 0) {
    console.warn('\n! dmg 生成失败（可忽略，已有 .app / zip）\n')
  }

  if (shouldPublish) {
    if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) {
      console.error('\n错误：发布更新需要 GH_TOKEN（GitHub Token，含 repo 权限）。\n')
      process.exit(1)
    }
    // 用签名后的 .app 生成 zip + latest-mac.yml 并上传；电子更新器消费这份元数据
    run('npx', ['electron-builder', '--mac', 'zip', '--prepackaged', path.join('release', archDir), '--publish', 'always'], {
      cwd: DESKTOP,
    })
    console.log('\n> 已发布：GitHub Releases（zip + latest-mac.yml）\n')
  }

  const releaseDirEarly = path.join(DESKTOP, 'release')
  if (fs.existsSync(appPath)) {
    const zipName = `${productName}-${desktopVersion}-${process.arch}-mac.zip`
    const zipPath = path.join(releaseDirEarly, zipName)
    if (!shouldPublish && !fs.existsSync(zipPath)) {
      console.log(`\n> ditto zip → ${zipName}\n`)
      spawnSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appPath, zipPath], {
        stdio: 'inherit',
      })
    }
    const installCmd = path.join(releaseDirEarly, 'INSTALL-TO-APPLICATIONS.command')
    fs.writeFileSync(
      installCmd,
      `#!/bin/bash
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)/${archDir}/${appFilename}"
DEST="/Applications/${appFilename}"
osascript -e 'quit app id "${desktopPackage.build.appId}"' 2>/dev/null || true
killall "${productName}" 2>/dev/null || true
sleep 1
rm -rf "$DEST"
cp -R "$SRC" "$DEST"
xattr -cr "$DEST"
open -a "$DEST"
echo "已安装并打开：$DEST"
`,
      { mode: 0o755 },
    )
  }
}

run('node', ['scripts/restore-dev-native-modules.mjs'])

const releaseDir = path.join(DESKTOP, 'release')
console.log('\n✓ 打包完成。安装包目录：')
console.log(`  ${releaseDir}`)
if (process.platform === 'darwin') {
  console.log('\nmacOS 安装任选其一：')
  console.log('  · 打开 release 中的 .dmg，拖入「应用程序」')
  console.log('  · 或双击 release/INSTALL-TO-APPLICATIONS.command')
  console.log('  · 或解压 *-mac.zip 后把 .app 拖入「应用程序」')
  console.log('之后可从启动台 / Dock 直接打开，无需再运行 npm 命令。')
  console.log('\n若经微信/AirDrop 发送后对方提示「已损坏」，在对方 Mac 上执行：')
  console.log('  bash scripts/macos-fix-quarantine-app.sh')
  console.log(`或：xattr -cr "/Applications/${appFilename}"`)
  console.log('然后右键应用 →「打开」一次。\n')
} else {
  console.log('')
}
