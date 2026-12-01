/**
 * 工作区内安全执行命令（终端进工具环）。
 * 优先 node-pty（真 TTY）；失败硬降级为管道 spawn，并在结果中标明 ptyMode。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { loadWorkspace } from './store.mjs'
import { PROJECT_DATA_DIR } from './paths.mjs'

const require = createRequire(import.meta.url)

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 180_000
const MAX_OUTPUT = 24_000
const MAX_VERIFICATION_LOG_BYTES = 8 * 1024 * 1024

function appendOutputTail(tail, data) {
  return (tail + String(data)).slice(-MAX_OUTPUT)
}

/**
 * @typedef {{ kind: 'pty', handle: { kill: Function, onData: Function, onExit: Function } } | { kind: 'child', handle: import('node:child_process').ChildProcess }}
 * ActiveRun
 */

/** @type {Map<string, ActiveRun>} */
const activeByRunId = new Map()

/**
 * 中止 Agent 工具环中的受控命令（可按 requestId / runId）
 * @param {string} [runId]
 */
export function abortWorkspaceRunCommand(runId) {
  const id = String(runId || '').trim()
  const killOne = (entry) => {
    try {
      if (entry.kind === 'pty') entry.handle.kill()
      else entry.handle.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }
  if (id) {
    const entry = activeByRunId.get(id)
    if (entry) {
      killOne(entry)
      activeByRunId.delete(id)
      return { ok: true, aborted: 1 }
    }
    return { ok: false, aborted: 0 }
  }
  let n = 0
  for (const [k, entry] of activeByRunId) {
    killOne(entry)
    activeByRunId.delete(k)
    n += 1
  }
  return { ok: n > 0, aborted: n }
}

const DENY_RE =
  /\b(rm\s+-rf\s+[\/~]|mkfs|dd\s+if=|:(){:|:&};:|curl\s+[^\n|]*\|\s*(ba)?sh|wget\s+[^\n|]*\|\s*(ba)?sh|shutdown|reboot|diskutil\s+erase|chmod\s+-R\s+777\s+\/)/i

/**
 * @param {string} cmd
 */
export function isDeniedCommand(cmd) {
  const c = String(cmd || '').trim()
  if (!c) return true
  if (DENY_RE.test(c)) return true
  if (/(^|[;&|])\s*rm\s+-rf\s+\.(?:\s|$)/i.test(c) && !/\.\/[\w.-]+/.test(c)) return true
  return false
}

/**
 * Ask 模式仅允许只读探测类命令
 * @param {string} cmd
 */
export function isAskSafeCommand(cmd) {
  const c = String(cmd || '').trim()
  if (!c) return false
  return /^(pytest\s+--collect-only|python\s+-m\s+pytest\s+--collect-only|npm\s+(test|run)\s+--dry-run|git\s+(status|diff|log|branch|rev-parse|show)|ls(\s|$)|pwd|which\s|python\s+--version|node\s+--version|npm\s+--version|pip\s+(list|show)|ruff\s+check|mypy\s+)/i.test(
    c,
  )
}

function resolveCwd(root, cwdRel) {
  const rel = String(cwdRel || '').replace(/\\/g, '/')
  if (!rel || rel === '.') return root
  if (path.isAbsolute(rel) || rel.split('/').includes('..')) return null
  const abs = path.resolve(root, rel)
  try {
    const real = fs.realpathSync(abs)
    const relative = path.relative(fs.realpathSync(root), real)
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null
    return fs.statSync(real).isDirectory() ? abs : null
  } catch {
    return null
  }
}

function tryLoadNodePty() {
  try {
    return require('node-pty')
  } catch {
    return null
  }
}

/**
 * @param {{
 *   command?: string,
 *   cwd?: string,
 *   timeoutMs?: number,
 *   mode?: string,
 *   runId?: string,
 * }} body
 */
export async function workspaceRunCommand(body) {
  const workspaceDir = loadWorkspace()
  if (!workspaceDir) return { ok: false, error: '未选择工作区' }
  const root = path.resolve(workspaceDir)
  if (body?.expectedWorkspace && path.resolve(body.expectedWorkspace) !== root) {
    return { ok: false, error: '任务工作区已切换，未执行命令' }
  }
  const requestedCommand = String(body?.command || '').trim()
  let command = requestedCommand
  if (!command) return { ok: false, error: 'empty command' }
  if (isDeniedCommand(command)) {
    return { ok: false, error: '命令被安全策略拒绝' }
  }
  const mode = String(body?.mode || 'agent').toLowerCase()
  if (mode === 'ask' && !isAskSafeCommand(command)) {
    return { ok: false, error: 'Ask 模式仅允许只读探测命令（如 git status / pytest --collect-only）' }
  }
  const cwd = resolveCwd(root, body?.cwd)
  if (!cwd) return { ok: false, error: '无效 cwd' }
  const directPytest = /^(?:pytest|python(?:3(?:\.\d+)?)?\s+-m\s+pytest)(?=\s|$)/
  if (body?.preferProjectTestEnvironment && directPytest.test(command)) {
    const environmentRoot = fs.existsSync(path.join(cwd, '.venv/pyvenv.cfg')) || fs.existsSync(path.join(cwd, 'venv/pyvenv.cfg')) ? cwd : root
    const environment = resolveWorkspacePytestEnvironment(environmentRoot)
    if (environment.error) {
      return { ok: false, errorCode: 'verification-unavailable', error: environment.error, command,
        cwd: path.relative(root, cwd) || '.', detected: 'pytest' }
    }
    if (environment.python) {
      const interpreter = path.join(environmentRoot, environment.python).replace(/'/g, "'\\''")
      command = command.replace(directPytest, () => `'${interpreter}' -m pytest`)
    }
  }
  const timeoutMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(5_000, Number(body?.timeoutMs) || DEFAULT_TIMEOUT_MS),
  )
  const runId = String(body?.runId || '').trim()
  const env = { ...process.env, FORCE_COLOR: '0', PYTHONUNBUFFERED: '1', TERM: 'xterm-256color' }

  let outputLog
  let fd
  let logBytes = 0
  let outputLogError
  let outputLogTruncated = false
  if (body?.testRunner || body?.recordVerificationLog) {
    try {
      const logs = path.join(PROJECT_DATA_DIR, 'verification-logs')
      fs.mkdirSync(logs, { recursive: true, mode: 0o700 })
      outputLog = path.join(logs, `${randomUUID()}.log`)
      fd = fs.openSync(outputLog, 'wx', 0o600)
    } catch (error) {
      outputLogError = error.message
    }
  }
  const onOutput = (chunk) => {
    if (fd == null || outputLogError) return
    const data = Buffer.from(chunk)
    const length = Math.min(data.length, MAX_VERIFICATION_LOG_BYTES - logBytes)
    try {
      if (length) logBytes += fs.writeSync(fd, data, 0, length)
      if (length < data.length) outputLogTruncated = true
    } catch (error) {
      outputLogError = error.message
    }
  }

  const nodePty = tryLoadNodePty()
  const options = { command, cwd, root, env, timeoutMs, runId, onOutput }
  let result
  try {
    result = nodePty ? await runViaPty(nodePty, options) : await runViaPipe({ ...options, ptyMode: 'pipe' })
  } finally {
    if (fd != null) fs.closeSync(fd)
  }
  if (fd != null) Object.assign(result, { outputLog, outputLogTruncated })
  if (outputLogError) result.outputLogError = outputLogError
  if (command !== requestedCommand) result.requestedCommand = requestedCommand
  if ((body?.testRunner || body?.recordVerificationLog) && result.exitCode === 127 &&
      /command not found|:\s*not found\b/i.test(String(result.output || ''))) {
    return { ...result, errorCode: 'verification-unavailable', error: String(result.output || '').trim().slice(-1200) }
  }
  if ((body?.testRunner === 'pytest' || directPytest.test(requestedCommand)) && !result.ok) {
    const output = String(result.output || '')
    if ((result.exitCode === 1 && /^(?:[^\n]+: )?No module named pytest\s*$/m.test(output)) ||
        (result.exitCode === 127 && /^zsh:\d+: command not found: pytest\s*$/m.test(output))) {
      return { ...result, errorCode: 'verification-unavailable', detected: 'pytest',
        error: '当前测试解释器无法启动 pytest。请在项目的 Python 环境安装已声明的测试依赖。' }
    }
  }
  return result
}

/**
 * @param {typeof import('node-pty')} nodePty
 * @param {{ command: string, cwd: string, root: string, env: NodeJS.ProcessEnv, timeoutMs: number, runId: string }} opts
 */
function runViaPty(nodePty, opts) {
  const { command, cwd, root, env, timeoutMs, runId, onOutput } = opts
  return new Promise((resolve) => {
    let ptyProc
    try {
      ptyProc = nodePty.spawn('/bin/zsh', ['-o', 'pipefail', '-lc', command], {
        name: 'xterm-256color',
        cols: 120,
        rows: 40,
        cwd,
        env,
      })
    } catch (e) {
      // 硬降级：标明非完整 PTY，禁止假装成功
      void runViaPipe({
        command,
        cwd,
        root,
        env,
        timeoutMs,
        runId,
        ptyMode: 'pipe',
        ptyFallbackReason: e?.message || String(e),
        onOutput,
      }).then(resolve)
      return
    }

    if (runId) activeByRunId.set(runId, { kind: 'pty', handle: ptyProc })
    let stdout = ''
    let killed = false
    let settled = false
    const timer = setTimeout(() => {
      killed = true
      try {
        ptyProc.kill()
      } catch {
        /* ignore */
      }
    }, timeoutMs)

    const finish = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (runId) activeByRunId.delete(runId)
      resolve(payload)
    }

    let outputLength = 0
    ptyProc.onData((d) => {
      onOutput?.(d)
      outputLength += d.length
      stdout = appendOutputTail(stdout, d)
    })
    ptyProc.onExit(({ exitCode, signal }) => {
      const aborted = Boolean(signal) && !killed
      const code = killed || aborted ? 124 : exitCode ?? 1
      // PTY 常带 ANSI；工具环回显保留可读正文，去掉光标控制以免污染气泡/trace
      const scrubbed = scrubPtyOutput(stdout).slice(0, MAX_OUTPUT)
      finish({
        ok: code === 0,
        exitCode: code,
        timedOut: killed,
        aborted,
        command,
        cwd: path.relative(root, cwd) || '.',
        output:
          scrubbed ||
          (killed ? '（超时无输出）' : aborted ? '（已中止）' : '（无输出）'),
        truncated: outputLength > MAX_OUTPUT,
        ptyMode: 'pty',
      })
    })
  })
}

/** 去掉常见 CSI/OSC，保留换行与可打印字符 */
function scrubPtyOutput(text) {
  return String(text || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][0-9A-Za-z]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
}

/**
 * @param {{
 *   command: string,
 *   cwd: string,
 *   root: string,
 *   env: NodeJS.ProcessEnv,
 *   timeoutMs: number,
 *   runId: string,
 *   ptyMode?: string,
 *   ptyFallbackReason?: string,
 * }} opts
 */
function runViaPipe(opts) {
  const { command, cwd, root, env, timeoutMs, runId, ptyMode = 'pipe', ptyFallbackReason, onOutput } = opts
  return new Promise((resolve) => {
    const child = spawn('/bin/zsh', ['-o', 'pipefail', '-lc', command], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (runId) activeByRunId.set(runId, { kind: 'child', handle: child })
    let stdout = ''
    let stderr = ''
    let outputLength = 0
    let killed = false
    let aborted = false
    const timer = setTimeout(() => {
      killed = true
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }, timeoutMs)
    child.stdout?.setEncoding('utf8').on('data', (d) => {
      onOutput?.(d)
      outputLength += d.length
      stdout = appendOutputTail(stdout, d)
    })
    child.stderr?.setEncoding('utf8').on('data', (d) => {
      onOutput?.(d)
      outputLength += d.length
      stderr = appendOutputTail(stderr, d)
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      if (runId) activeByRunId.delete(runId)
      resolve({
        ok: false,
        error: e.message,
        command,
        cwd: path.relative(root, cwd) || '.',
        ptyMode,
        ...(ptyFallbackReason ? { ptyFallbackReason } : {}),
      })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (runId) activeByRunId.delete(runId)
      aborted = signal === 'SIGKILL' && !killed
      const exitCode = killed || aborted ? 124 : code ?? 1
      const out = (stdout + (stderr ? `\n${stderr}` : '')).slice(-MAX_OUTPUT)
      resolve({
        ok: exitCode === 0,
        exitCode,
        timedOut: killed,
        aborted,
        command,
        cwd: path.relative(root, cwd) || '.',
        output:
          out ||
          (killed ? '（超时无输出）' : aborted ? '（已中止）' : '（无输出）'),
        truncated: outputLength > MAX_OUTPUT,
        ptyMode,
        ...(ptyFallbackReason ? { ptyFallbackReason } : {}),
      })
    })
  })
}

function resolveWorkspacePytestEnvironment(root) {
  const venv = ['venv', '.venv'].find((dir) => fs.existsSync(path.join(root, dir, 'pyvenv.cfg')))
  if (!venv) return {}
  const python = path.join(venv, 'bin', 'python')
  try {
    fs.accessSync(path.join(root, python), fs.constants.X_OK)
    return { python }
  } catch {
    return { error: `项目测试环境的 Python 无法执行（${python}）。请修复该虚拟环境后再验证。` }
  }
}

function ciPytestTargets(root) {
  const workflows = path.join(root, '.github/workflows')
  const commands = new Set()
  if (!fs.existsSync(workflows)) return []
  for (const entry of fs.readdirSync(workflows, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue
    const source = fs.readFileSync(path.join(workflows, entry.name), 'utf8')
    for (const line of source.split(/\r?\n/)) {
      const args = /^\s*(?:-\s+)?(?:run:\s*)?(?:python(?:3(?:\.\d+)?)?\s+-m\s+)?pytest\s+([\w./ -]+)\s*$/.exec(line)?.[1].trim().split(/\s+/)
      if (!args || !args.every((arg) => /^-(?:q|v){1,3}$/.test(arg) ||
        (/^[\w./-]+$/.test(arg) && !arg.startsWith('-') && !path.isAbsolute(arg) &&
          !arg.split('/').includes('..') && fs.existsSync(path.join(root, arg))))) continue
      const targets = args.filter((arg) => !arg.startsWith('-'))
      if (targets.length) commands.add(targets.join(' '))
    }
  }
  return [...commands]
}

function containsPythonTests(root) {
  const tests = path.join(root, 'tests')
  if (!fs.existsSync(tests) || !fs.statSync(tests).isDirectory()) return false
  const dirs = [tests]
  for (let inspected = 0; dirs.length && inspected < 100; inspected += 1) {
    const dir = dirs.shift()
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && /^(?:test_.+|.+_test)\.py$/.test(entry.name)) return true
      if (entry.isDirectory() && !entry.name.startsWith('.')) dirs.push(path.join(dir, entry.name))
    }
  }
  return false
}

export function detectWorkspaceTestCommand(root, extraArgs = '') {
  const hasPytest =
    fs.existsSync(path.join(root, 'pytest.ini')) ||
    containsPythonTests(root) ||
    fs.existsSync(path.join(root, 'conftest.py')) ||
    (fs.existsSync(path.join(root, 'pyproject.toml')) &&
      /pytest/i.test(fs.readFileSync(path.join(root, 'pyproject.toml'), 'utf8').slice(0, 4000))) ||
    (fs.existsSync(path.join(root, 'requirements.txt')) &&
      /pytest/i.test(fs.readFileSync(path.join(root, 'requirements.txt'), 'utf8')))

  const pkgPath = path.join(root, 'package.json')
  let pkg = null
  if (fs.existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    } catch {
      /* ignore */
    }
  }
  const extra = String(extraArgs || '').trim()
  const suffix = extra ? ` ${extra}` : ''
  const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) }
  const packageRunner = fs.existsSync(path.join(root, 'pnpm-lock.yaml'))
    ? 'pnpm'
    : fs.existsSync(path.join(root, 'bun.lockb')) || fs.existsSync(path.join(root, 'bun.lock'))
      ? 'bun'
      : fs.existsSync(path.join(root, 'yarn.lock'))
        ? 'yarn'
        : 'npm'
  if (scripts.test) {
    const command = packageRunner === 'npm'
      ? `npm test${extra ? ` -- ${extra}` : ''}`
      : packageRunner === 'yarn'
        ? `yarn test${suffix}`
        : `${packageRunner} test${suffix}`
    return { command, detected: `${packageRunner}-test` }
  }
  if (hasPytest) {
    const environment = resolveWorkspacePytestEnvironment(root)
    if (environment.error) return { command: '', detected: 'pytest', error: environment.error }
    const ciTargets = extra ? [] : ciPytestTargets(root)
    if (ciTargets.length > 1) {
      return { command: '', detected: 'pytest', error: `CI 声明了多个测试范围，请指定本步的测试目录：${ciTargets.join('、')}。` }
    }
    return { command: `${environment.python ? './' + environment.python : 'python3'} -m pytest -q${ciTargets.length ? ` ${ciTargets[0]}` : suffix}`, detected: 'pytest' }
  }
  if (deps.vitest || fs.existsSync(path.join(root, 'vitest.config.ts')) || fs.existsSync(path.join(root, 'vitest.config.js'))) {
    return { command: `npx vitest run${suffix}`, detected: 'vitest' }
  }
  if (deps.jest || fs.existsSync(path.join(root, 'jest.config.js')) || fs.existsSync(path.join(root, 'jest.config.ts'))) {
    return { command: `npx jest${suffix}`, detected: 'jest' }
  }
  if (deps.mocha) return { command: `npx mocha${suffix}`, detected: 'mocha' }
  if (fs.existsSync(path.join(root, 'Cargo.toml'))) {
    return { command: `cargo test${suffix}`, detected: 'cargo-test' }
  }
  if (fs.existsSync(path.join(root, 'go.mod'))) {
    return { command: `go test ./...${suffix}`, detected: 'go-test' }
  }
  if (fs.existsSync(path.join(root, 'pom.xml'))) {
    const runner = fs.existsSync(path.join(root, 'mvnw')) ? './mvnw' : 'mvn'
    return { command: `${runner} test${suffix}`, detected: 'maven-test' }
  }
  if (
    fs.existsSync(path.join(root, 'build.gradle')) ||
    fs.existsSync(path.join(root, 'build.gradle.kts')) ||
    fs.existsSync(path.join(root, 'gradlew'))
  ) {
    const runner = fs.existsSync(path.join(root, 'gradlew')) ? './gradlew' : 'gradle'
    return { command: `${runner} test${suffix}`, detected: 'gradle-test' }
  }
  const makefile = ['Makefile', 'makefile'].map((name) => path.join(root, name)).find(fs.existsSync)
  if (makefile && /^test\s*:/m.test(fs.readFileSync(makefile, 'utf8'))) {
    return { command: `make test${suffix}`, detected: 'make-test' }
  }
  if (scripts.typecheck) {
    return { command: `${packageRunner} run typecheck${suffix}`, detected: `${packageRunner}-typecheck` }
  }
  if (scripts.lint) {
    return { command: `${packageRunner} run lint${suffix}`, detected: `${packageRunner}-lint` }
  }
  if (fs.existsSync(path.join(root, 'tsconfig.json'))) {
    return { command: `npx tsc --noEmit${suffix}`, detected: 'tsc' }
  }
  return { command: '', detected: '', error: '未探测到可用测试、类型检查或 lint 命令；请用 run_command 指定命令' }
}

export function planWorkspaceVerification(root, affectedPaths = [], extraArgs = '') {
  if (extraArgs) return [{ ...detectWorkspaceTestCommand(root, extraArgs), cwd: '.' }]
  const manifest = path.join(root, '.claudecode', 'verification.json')
  if (fs.existsSync(manifest)) {
    try {
      const { checks } = JSON.parse(fs.readFileSync(manifest, 'utf8'))
      if (!Array.isArray(checks) || !checks.length) throw new Error('checks 必须包含至少一条检查')
      const selected = []
      for (const entry of checks) {
        const command = typeof entry?.command === 'string' ? entry.command.trim() : ''
        const cwd = entry?.cwd ?? '.'
        const paths = entry?.paths ?? []
        if (!command || typeof cwd !== 'string' || !resolveCwd(root, cwd) ||
          !Array.isArray(paths) || !paths.every((prefix) => typeof prefix === 'string' && prefix &&
            prefix === path.posix.normalize(prefix) && !path.posix.isAbsolute(prefix) && !prefix.split('/').includes('..'))) {
          throw new Error('每条检查需要 command、工作区内的 cwd，以及可选的相对路径前缀 paths')
        }
        if (!paths.length || !affectedPaths.length || affectedPaths.some((file) => paths.some((prefix) =>
          file === prefix || file.startsWith(`${prefix.replace(/\/$/, '')}/`)))) {
          selected.push({ command, cwd, detected: 'workspace-config' })
        }
      }
      if (!selected.length) throw new Error('没有适用于本轮改动的检查')
      return selected
    } catch (error) {
      return [{ command: '', cwd: '.', detected: 'workspace-config', error: `项目验证配置不可用：${error.message}` }]
    }
  }
  if (!affectedPaths.length) return [{ ...detectWorkspaceTestCommand(root), cwd: '.' }]
  const marker = /^(?:package\.json|pyproject\.toml|pytest\.ini|Cargo\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|Makefile)$/
  const checks = new Map()
  for (const file of affectedPaths) {
    const rel = String(file).replace(/\\/g, '/')
    if (!rel || path.isAbsolute(rel) || rel.split('/').includes('..')) continue
    for (let dir = path.posix.dirname(rel); ; dir = path.posix.dirname(dir)) {
      const absolute = resolveCwd(root, dir)
      if (dir === '.' || (absolute && fs.readdirSync(absolute).some((name) => marker.test(name)))) {
        if (!checks.has(dir)) checks.set(dir, { ...detectWorkspaceTestCommand(absolute), cwd: dir })
        break
      }
    }
  }
  return checks.size ? [...checks.values()] : [{ ...detectWorkspaceTestCommand(root), cwd: '.' }]
}

/**
 * 自动探测并运行测试
 * @param {{ mode?: string, timeoutMs?: number, extraArgs?: string }} body
 */
export async function workspaceRunTests(body) {
  const workspaceDir = loadWorkspace()
  if (!workspaceDir) return { ok: false, error: '未选择工作区' }
  const root = path.resolve(workspaceDir)
  if (body?.expectedWorkspace && path.resolve(body.expectedWorkspace) !== root) {
    return { ok: false, error: '任务工作区已切换，未执行命令' }
  }
  const mode = String(body?.mode || 'agent').toLowerCase()
  if (mode === 'ask') {
    return { ok: false, error: 'Ask 模式禁止跑测试；请切换 Agent' }
  }
  const affectedPaths = Array.isArray(body?.affectedPaths) ? body.affectedPaths : []
  const checks = planWorkspaceVerification(root, affectedPaths, body?.extraArgs)
  const results = []
  for (const check of checks) {
    if (!check.command) {
      return { ok: false, errorCode: 'verification-unavailable', error: check.error, cwd: check.cwd, detected: check.detected, checks: results }
    }
    const result = await workspaceRunCommand({
      command: check.command,
      cwd: check.cwd,
      expectedWorkspace: root,
      testRunner: check.detected,
      preferProjectTestEnvironment: true,
      mode,
      timeoutMs: body?.timeoutMs || 150_000,
      runId: body?.runId,
    })
    results.push({ ...result, detected: check.detected })
    if (!result.ok) break
  }
  return results.length === 1 ? results[0] : { ...results.at(-1), checks: results }
}
