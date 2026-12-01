#!/usr/bin/env node
/**
 * 打包版 PATH 闸门：
 * GUI 启动的 Electron 只继承 launchd 的最小 PATH，MCP 配置里的 `node`
 * （以及 `#!/usr/bin/env node` 的本地 bin）会 spawn ENOENT。
 *
 * 断言：
 * 1) desktop/shell-env.mjs 通过用户登录 shell 解析 PATH，并带通用兜底目录；
 * 2) runtime.mjs 在任何后端子进程启动前解析 PATH 并注入 env；
 * 3) shell-env.mjs 进 asar（build.files）；
 * 4) server/mcp-health.mjs 的健康检查同样能发现 node（不依赖进程 PATH）；
 * 5) 不含写死的用户目录/项目名。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8')
}

const shellEnv = read('desktop/shell-env.mjs')
const runtime = read('desktop/runtime.mjs')
const mcpHealth = read('server/mcp-health.mjs')
const desktopPkg = JSON.parse(read('desktop/package.json'))

// 1) 登录 shell + 通用兜底
assert.match(shellEnv, /export function resolveLoginShellPath/, '必须有登录 shell PATH 解析')
assert.match(shellEnv, /export function buildAugmentedPath/, '必须提供 PATH 合并')
assert.match(shellEnv, /export async function resolvePackagedPath/, '必须提供打包版 PATH 解析入口')
assert.ok(shellEnv.includes("'-ilc'"), '登录 shell 需以 interactive+login 读取配置（-ilc）')
assert.match(shellEnv, /os\.userInfo\(\)\.shell/, 'shell 来源应为用户自身配置，不能写死解释器')
assert.match(shellEnv, /WB_SHELL_PATH_PROBE/, '探测进程需带标记环境变量')
for (const marker of ['.nvm', '.fnm', 'fnm', '.volta', '.asdf', 'mise', '.nodenv', ".local", 'homebrew']) {
  assert.ok(shellEnv.includes(marker), `兜底目录应覆盖 ${marker}`)
}
assert.match(shellEnv, /statSync\(dir\)\.isDirectory\(\)/, '兜底目录只保留真实存在的目录')
assert.ok(!/\/Users\/[A-Za-z]/.test(shellEnv), '不得写死用户目录')

// 2) runtime 在子进程启动前注入
assert.match(runtime, /from '\.\/shell-env\.mjs'/, 'runtime 必须使用 shell-env')
assert.match(runtime, /await resolvePackagedPath\(\)/, '启动时必须解析登录 shell PATH')
assert.match(runtime, /PATH: backendPath/, '后端子进程必须继承解析后的 PATH')
const resolveIdx = runtime.indexOf('await resolvePackagedPath()')
const spawnIdx = runtime.indexOf('\n  spawnSupervisedBridge(paths, ports)')
assert.ok(resolveIdx !== -1 && spawnIdx !== -1 && resolveIdx < spawnIdx, 'PATH 解析必须早于 Bridge 启动')
assert.ok(!/\/Users\/[A-Za-z]/.test(runtime), 'runtime 不得写死用户目录')

// 3) 进 asar
assert.ok(desktopPkg.build.files.includes('shell-env.mjs'), 'shell-env.mjs 必须打进 app.asar')

// 4) 健康检查侧同样可发现 node
assert.match(mcpHealth, /export function discoverToolDirs/, '健康检查必须通用发现工具目录')
assert.match(mcpHealth, /const extraDirs = discoverToolDirs\(\)/, 'augmentSearchPath 使用发现结果')
assert.match(mcpHealth, /versionBinDirs/, '需覆盖版本管理器目录')
assert.ok(mcpHealth.includes("'.local'"), '需覆盖 ~/.local/<tool>/bin')
assert.ok(!/\/Users\/[A-Za-z]/.test(mcpHealth), '健康检查不得写死用户目录')

// 5) 行为校验
const {
  buildAugmentedPath,
  resolveLoginShellPath,
  wellKnownToolDirs,
} = await import(pathToFileURL(path.join(ROOT, 'desktop/shell-env.mjs')).href)
const sep = path.delimiter
const merged = buildAugmentedPath(`/custom/one${sep}/custom/two`, `/shell/a${sep}/custom/one`)
const mergedParts = merged.split(sep)
assert.equal(mergedParts[0], '/shell/a', '登录 shell 的目录应排在前面')
assert.ok(mergedParts.includes('/custom/two'), '当前 PATH 不得丢失')
assert.equal(new Set(mergedParts).size, mergedParts.length, 'PATH 必须去重')
assert.ok(!mergedParts.includes('/custom/one') || mergedParts.indexOf('/custom/one') < mergedParts.indexOf('/custom/two'))
const shellPath = await resolveLoginShellPath(6000)
assert.equal(typeof shellPath, 'string', '登录 shell 探测不得抛错')
if (process.platform === 'win32') {
  assert.equal(shellPath, '')
} else {
  assert.ok(shellPath.length > 0, '登录 shell 应解析出非空 PATH')
}
const toolDirs = wellKnownToolDirs()
assert.ok(Array.isArray(toolDirs) && toolDirs.length > 0, '兜底目录清单不应为空')
assert.ok(toolDirs.every((dir) => typeof dir === 'string') && toolDirs.every((dir) => path.isAbsolute(dir) || process.platform === 'win32'))
assert.ok(toolDirs.some((dir) => dir.startsWith(os.homedir())), '兜底目录应覆盖用户目录下的工具链')

console.log('check-desktop-shell-path: ok')
