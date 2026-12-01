/**
 * 打包版子进程环境：解析用户登录 shell 的 PATH。
 *
 * 从 Finder / Launchpad 启动的 GUI 应用只会继承 launchd 的最小 PATH
 * （/usr/bin:/bin:/usr/sbin:/sbin）。用户在 .zshrc / .zprofile 里配置的
 * node、npm、python 等（nvm、fnm、volta、asdf、mise、~/.local 等）都不在其中，
 * 于是 MCP 的 `node` 命令 spawn ENOENT、`#!/usr/bin/env node` 脚本报
 * `env: node: No such file or directory`。
 *
 * 这里的做法是通用的：
 * 1) 用用户自己的登录 shell（不写死解释器）输出 PATH；
 * 2) 解析失败时，扫描各包管理器/工具链的标准安装位置做兜底；
 * 3) 与当前 PATH 合并去重后再传给子进程。
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MARK_BEGIN = '__WB_SHELL_PATH_BEGIN__'
const MARK_END = '__WB_SHELL_PATH_END__'
const SHELL_PROBE_TIMEOUT_MS = 4000

function splitPathValue(value) {
  const sep = path.delimiter
  return String(value || '')
    .split(sep)
    .map((part) => part.trim())
    .filter(Boolean)
}

function existingDir(dir) {
  try {
    return Boolean(dir) && fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function listChildDirs(parent) {
  try {
    return fs
      .readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

/** 版本号目录按字典序倒排，尽量让较新的工具链排在前面 */
function versionDirs(parent, suffixSegments) {
  return listChildDirs(parent)
    .sort()
    .reverse()
    .map((name) => path.join(parent, name, ...suffixSegments))
}

/**
 * 各版本管理器 / 工具链的标准安装位置（只取实际存在的目录）。
 * 这是兜底路径，正常情况下登录 shell 的 PATH 已经覆盖。
 * @returns {string[]}
 */
export function wellKnownToolDirs() {
  const home = os.homedir()
  if (!home) return []
  /** @type {string[]} */
  const dirs = []

  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
    const localAppData = process.env.LOCALAPPDATA || ''
    const appData = process.env.APPDATA || ''
    dirs.push(
      path.join(programFiles, 'nodejs'),
      localAppData ? path.join(localAppData, 'Programs', 'nodejs') : '',
      appData ? path.join(appData, 'npm') : '',
      path.join(home, '.volta', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, '.cargo', 'bin'),
      path.join(home, '.local', 'bin'),
    )
    return dirs.filter(Boolean)
  }

  dirs.push(
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/opt/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.asdf', 'shims'),
    path.join(home, '.local', 'share', 'mise', 'shims'),
    path.join(home, '.nodenv', 'shims'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.deno', 'bin'),
  )

  // ~/.local/<tool>/bin（例如把 Node 解压安装到 ~/.local/node）
  for (const name of listChildDirs(path.join(home, '.local'))) {
    dirs.push(path.join(home, '.local', name, 'bin'))
  }
  // nvm / fnm / nodenv 的版本目录
  dirs.push(...versionDirs(path.join(home, '.nvm', 'versions', 'node'), ['bin']))
  dirs.push(
    ...versionDirs(path.join(home, '.fnm', 'node-versions'), ['installation', 'bin']),
    ...versionDirs(
      path.join(home, 'Library', 'Application Support', 'fnm', 'node-versions'),
      ['installation', 'bin'],
    ),
    ...versionDirs(path.join(home, '.nodenv', 'versions'), ['bin']),
  )
  return dirs
}

/**
 * 读取用户登录 shell 的 PATH。
 * 交互式 + 登录（-ilc）才能覆盖只写在 .zshrc 里的配置；带标记解析，
 * 忽略 shell 启动脚本打印的其他内容。失败或超时返回空字符串。
 * @param {number} [timeoutMs]
 * @returns {Promise<string>}
 */
export function resolveLoginShellPath(timeoutMs = SHELL_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      resolve('')
      return
    }
    const shell =
      (typeof process.env.SHELL === 'string' && process.env.SHELL) ||
      (() => {
        try {
          return os.userInfo().shell || ''
        } catch {
          return ''
        }
      })() ||
      '/bin/sh'
    if (!path.isAbsolute(shell) || !fs.existsSync(shell)) {
      resolve('')
      return
    }
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const script = `printf '\\n%s%s%s\\n' '${MARK_BEGIN}' "$PATH" '${MARK_END}'`
    let child
    try {
      child = execFile(
        shell,
        ['-ilc', script],
        {
          timeout: timeoutMs,
          killSignal: 'SIGKILL',
          maxBuffer: 512 * 1024,
          env: { ...process.env, WB_SHELL_PATH_PROBE: '1' },
        },
        (_error, stdout) => {
          const text = String(stdout || '')
          const begin = text.lastIndexOf(MARK_BEGIN)
          const end = begin === -1 ? -1 : text.indexOf(MARK_END, begin + MARK_BEGIN.length)
          finish(begin === -1 || end === -1 ? '' : text.slice(begin + MARK_BEGIN.length, end).trim())
        },
      )
    } catch {
      finish('')
      return
    }
    child?.on?.('error', () => finish(''))
    child?.unref?.()
  })
}

/**
 * 合并 PATH：登录 shell 优先，其次当前 PATH，最后是标准安装位置（仅保留存在的目录）。
 * @param {string} currentPath
 * @param {string} [shellPath]
 * @returns {string}
 */
export function buildAugmentedPath(currentPath, shellPath = '') {
  const sep = path.delimiter
  /** @type {string[]} */
  const ordered = []
  const seen = new Set()
  const push = (dir) => {
    const value = String(dir || '').trim()
    if (!value || seen.has(value)) return
    seen.add(value)
    ordered.push(value)
  }
  for (const dir of splitPathValue(shellPath)) push(dir)
  for (const dir of splitPathValue(currentPath)) push(dir)
  for (const dir of wellKnownToolDirs()) {
    if (existingDir(dir)) push(dir)
  }
  return ordered.join(sep)
}

/**
 * 打包版后端子进程应使用的 PATH：登录 shell PATH + 当前 PATH + 兜底目录。
 * @param {string} [currentPath]
 * @returns {Promise<string>}
 */
export async function resolvePackagedPath(currentPath = process.env.PATH || '') {
  const shellPath = await resolveLoginShellPath()
  return buildAugmentedPath(currentPath, shellPath)
}
