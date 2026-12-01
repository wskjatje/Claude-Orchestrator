/**
 * 解析本机 graphify、报告状态、执行 update/export。
 * 不静默安装；缺失时返回明确错误。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { loadWorkspace } from './store.mjs'

const execFileAsync = promisify(execFile)
const GRAPH_HTML_NODE_LIMIT = 5_000

function graphHtmlReadable(file) {
  try {
    fs.accessSync(file, fs.constants.R_OK)
    return fs.statSync(file).isFile() && fs.statSync(file).size > 0
  } catch { return false }
}

export function workspaceGraphHtmlPath(workspaceDir, variant = 'graph') {
  if (!workspaceDir || !['graph', 'status'].includes(variant)) return null
  try {
    const root = fs.realpathSync(workspaceDir)
    const out = path.join(root, 'graphify-out')
    const file = path.join(out, variant === 'status' ? 'graph-status.html' : 'graph.html')
    if (!graphHtmlReadable(file) || fs.realpathSync(file) !== file) return null
    const graph = fs.statSync(path.join(out, 'graph.json'), { throwIfNoEntry: false })
    if (variant === 'graph' && (!graph || fs.statSync(file).mtimeMs < graph.mtimeMs)) return null
    return file
  } catch { return null }
}

async function exportGraphHtml(root, cmd) {
  const out = path.join(root, 'graphify-out')
  if (fs.realpathSync(out) !== out) return { ok: false, error: '图谱输出目录指向工作区之外' }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'graphify-html-'))
  const stage = path.join(temp, 'graphify-out')
  const target = path.join(out, 'graph.html')
  const pending = `${target}.${randomUUID()}.tmp`
  try {
    fs.mkdirSync(stage)
    fs.copyFileSync(path.join(out, 'graph.json'), path.join(stage, 'graph.json'))
    const graph = JSON.parse(fs.readFileSync(path.join(stage, 'graph.json'), 'utf8'))
    const args = graph.nodes?.length > GRAPH_HTML_NODE_LIMIT
      ? ['cluster-only', temp, '--no-label']
      : ['export', 'html']
    const { stdout, stderr } = await runGraphify(cmd, args, { cwd: temp, timeout: 120_000 })
    const html = path.join(stage, 'graph.html')
    if (!graphHtmlReadable(html)) {
      return { ok: false, error: '图谱工具未生成可读取的 HTML', output: stdout + stderr }
    }
    fs.copyFileSync(html, pending)
    fs.renameSync(pending, target)
    return { ok: true, output: stdout + stderr }
  } finally {
    fs.rmSync(pending, { force: true })
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

/** @typedef {{ kind: 'bin', bin: string } | { kind: 'python', python: string }} GraphifyCmd */

/**
 * @param {string} root
 * @returns {GraphifyCmd | null}
 */
export function resolveGraphifyCmd(root) {
  const envBin = process.env.WORKBENCH_GRAPHIFY?.trim()
  if (envBin && fs.existsSync(path.resolve(envBin))) {
    return { kind: 'bin', bin: path.resolve(envBin) }
  }

  const which = process.platform === 'win32' ? 'where' : 'which'
  try {
    const out = execFileSync(which, ['graphify'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean)
    if (first && fs.existsSync(first)) return { kind: 'bin', bin: first }
  } catch {
    /* */
  }

  const envPy = process.env.WORKBENCH_GRAPHIFY_PYTHON?.trim()
  const candidates = [
    envPy ? path.resolve(envPy) : '',
    'python3',
    'python',
  ].filter(Boolean)

  for (const py of candidates) {
    try {
      execFileSync(py, ['-c', 'import graphify'], {
        encoding: 'utf8',
        timeout: 8_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      return { kind: 'python', python: py }
    } catch {
      /* */
    }
  }
  return null
}

/**
 * @param {GraphifyCmd} cmd
 * @param {string[]} args
 * @param {{ cwd?: string, timeout?: number }} [opts]
 */
function runGraphify(cmd, args, opts = {}) {
  const timeout = opts.timeout ?? 120_000
  const cwd = opts.cwd
  if (cmd.kind === 'bin') {
    return execFileAsync(cmd.bin, args, {
      cwd,
      timeout,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: process.env,
    })
  }
  return execFileAsync(cmd.python, ['-m', 'graphify', ...args], {
    cwd,
    timeout,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    env: process.env,
  })
}

/**
 * @param {string} [workspaceDir]
 */
export function graphifyStatus(workspaceDir) {
  const wd = workspaceDir || loadWorkspace()
  if (!wd) return { ok: false, error: '未选择工作区' }
  const root = canonicalRoot(wd)
  if (!root) return { ok: false, error: '工作区不可读取' }
  const outDir = path.join(root, 'graphify-out')
  const graphJson = path.join(outDir, 'graph.json')
  const needsFlag = path.join(outDir, '.needs_update')
  const cmd = graphifyCommand(root)
  let mtimeMs = 0
  if (fs.existsSync(graphJson)) {
    try {
      mtimeMs = fs.statSync(graphJson).mtimeMs
    } catch {
      mtimeMs = 0
    }
  }
  return {
    ok: true,
    graphJson: fs.existsSync(graphJson),
    graphHtml: Boolean(workspaceGraphHtmlPath(root)),
    needsUpdate: fs.existsSync(needsFlag),
    cli: Boolean(cmd),
    cliKind: cmd?.kind || null,
    cliError: cmd
      ? null
      : '未找到 graphify（需 Python≥3.10）。安装：pip install graphifyy 或 uv tool install graphifyy；或设置 WORKBENCH_GRAPHIFY / WORKBENCH_GRAPHIFY_PYTHON',
    graphMtimeMs: mtimeMs,
    workspace: root,
    updating: Boolean(updates.get(root)?.running || updates.get(root)?.timer),
    rebuilding: Boolean(updates.get(root)?.running),
    updateError: updates.get(root)?.error || watcherErrors.get(root) || null,
  }
}

/**
 * @param {string} root
 * @param {GraphifyCmd} cmd
 * @param {{ exportHtml?: boolean, forceAst?: boolean }} [opts]
 */
async function runUpdate(root, cmd, opts = {}) {
  let output = ''
  const out = path.join(root, 'graphify-out')
  const graphPath = path.join(out, 'graph.json')
  const needsFlag = path.join(out, '.needs_update')
  if ([out, graphPath].some(p => fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink())) {
    return { ok: false, error: '图谱目录或数据文件指向符号链接' }
  }
  const exportOnly = opts.exportHtml && !opts.forceAst && fs.existsSync(graphPath) && !fs.existsSync(needsFlag)
  try {
    if (!exportOnly) {
      const { stdout, stderr } = await runGraphify(cmd, ['update', root, '--no-cluster'], {
        cwd: root,
        timeout: 180_000,
      })
      output += String(stdout || '')
      if (stderr) output += `\n${stderr}`
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    const errOut = e && typeof e === 'object' && 'stderr' in e ? String(e.stderr || '') : ''
    return { ok: false, error: `graphify update 失败：${msg}${errOut ? `\n${errOut}` : ''}`, output }
  }

  if (opts.exportHtml) {
    try {
      const result = await exportGraphHtml(root, cmd)
      output += `\n${result.output || ''}`
      if (!result.ok) return { ...result, output }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { ok: false, error: `graphify export html 失败：${msg}`, output }
    }
  }

  if (!fs.existsSync(graphPath)) {
    return { ok: false, error: 'update 结束但 graphify-out/graph.json 不存在', output }
  }

  if (cmd.kind === 'python') {
    const pinned = path.join(root, 'graphify-out', '.graphify_python')
    try {
      fs.mkdirSync(path.dirname(pinned), { recursive: true })
      fs.writeFileSync(pinned, cmd.python, 'utf8')
    } catch {
      /* */
    }
  }

  return {
    ok: true,
    output,
    graphJson: true,
    graphHtml: graphHtmlReadable(path.join(root, 'graphify-out', 'graph.html')),
  }
}

/**
 * AST 增量更新 + 导出 HTML。失败不返回 ok。
 * @param {string} [workspaceDir]
 */
export async function buildWorkspaceGraph(workspaceDir) {
  return requestGraphUpdate(workspaceDir || loadWorkspace(), true)
}

/**
 * 写盘后后台 AST 更新（不强制 export html）
 * @param {string} [workspaceDir]
 */
export async function updateWorkspaceGraphAst(workspaceDir) {
  return requestGraphUpdate(workspaceDir || loadWorkspace(), false)
}

const updates = new Map()
const commandCache = new Map()
const watcherErrors = new Map()
let emitGraphChanged = () => {}
let workspaceWatcher = null
const UPDATE_DELAY_MS = 400
const SCAN_INTERVAL_MS = 1_500
const IGNORED_DIRS = new Set(['graphify-out', '.git', '.claudecode', 'node_modules', 'dist', 'dist-electron', 'build', 'coverage', '.cache', '__pycache__', '.venv', 'venv'])
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|pyi?|go|rs|java|kt|kts|swift|cs|rb|rake|php|c|cc|cpp|cxx|h|hh|hpp|m|mm|vue|svelte|astro|lua|luau|dart|scala|sh|bash|sql|json|tf(?:vars)?|hcl|zig|exs?|erl|hrl|escript|r|jl|ps1|psm1|psd1|ejs|ets|vb|cbl|cob(?:ol)?|cpy|groovy|gradle|cu|cuh|metal|toc|ml|mli|v|svh?|vh|f\d*|pas|pp|dpr|dpk|lpr|inc|dfm|lfm|lpk|dm[eimf]?|slnx?|csproj|fsproj|vbproj|xaml|razor|cshtml|cls|trigger|lisp|cl|lsp|asd|robot|resource|sol)$/i

function canonicalRoot(workspace) {
  if (!workspace) return null
  try { return fs.realpathSync(workspace) } catch { return null }
}

function graphifyCommand(root, refresh = false) {
  const cached = commandCache.get(root)
  if (!refresh && cached && (cached.command || Date.now() - cached.at < 30_000)) return cached.command
  const command = resolveGraphifyCmd(root)
  commandCache.set(root, { command, at: Date.now() })
  return command
}

function graphUpdateState(root) {
  if (!updates.has(root)) updates.set(root, { timer: null, running: false, queue: [], error: null })
  return updates.get(root)
}

function notifyGraphChanged(root) {
  const state = updates.get(root)
  emitGraphChanged({ workspace: root, updating: Boolean(state?.running || state?.timer), error: state?.error || watcherErrors.get(root) || null })
}

export function setGraphifyChangedEmitter(fn) { emitGraphChanged = fn }

async function drainGraphUpdates(root, state) {
  if (state.running) return
  state.running = true
  while (state.queue.length) {
    const batch = state.queue.splice(0)
    const exportHtml = batch.some(job => job.exportHtml)
    const flag = path.join(root, 'graphify-out', '.needs_update')
    let stamp
    let result
    try {
      stamp = fs.lstatSync(flag, { throwIfNoEntry: false })?.mtimeMs
      const cmd = graphifyCommand(root, batch.some(job => job.resolve))
      result = cmd
        ? await runUpdate(root, cmd, { exportHtml, forceAst: batch.some(job => job.forceAst) })
        : { ok: false, error: '未找到本机 graphify，无法更新结构索引' }
      if (result.ok && stamp != null && fs.lstatSync(flag, { throwIfNoEntry: false })?.mtimeMs === stamp && !state.queue.length) {
        fs.rmSync(flag, { force: true })
      }
    } catch (error) {
      result = { ok: false, error: error.message }
    }
    state.error = result.ok ? null : result.error
    for (const job of batch) job.resolve?.(result)
    // 等待最后一批文件事件的防抖窗口结束。
    if (state.timer) break
  }
  state.running = false
  notifyGraphChanged(root)
}

function requestGraphUpdate(workspace, exportHtml) {
  const root = canonicalRoot(workspace)
  if (!root) return Promise.resolve({ ok: false, error: '未选择可读取的工作区' })
  const state = graphUpdateState(root)
  return new Promise(resolve => {
    state.queue.push({ exportHtml, forceAst: !exportHtml, resolve })
    clearTimeout(state.timer)
    state.timer = null
    if (!state.running) {
      void drainGraphUpdates(root, state)
      if (state.running) notifyGraphChanged(root)
    }
  })
}

function scheduleGraphifyUpdate(root, delayMs = UPDATE_DELAY_MS) {
  const state = graphUpdateState(root)
  const wasPending = state.timer || state.running
  if (!state.queue.some(job => !job.resolve)) state.queue.push({ forceAst: true })
  clearTimeout(state.timer)
  state.timer = setTimeout(() => {
    state.timer = null
    void drainGraphUpdates(root, state)
  }, delayMs)
  state.timer.unref()
  if (!wasPending) notifyGraphChanged(root)
}

function shouldTrackPath(relative) {
  const parts = String(relative || '').split(/[/\\]/)
  return !parts.some(part => IGNORED_DIRS.has(part) || part === '..')
}

function isGraphSource(relative) {
  return relative === '.graphifyignore' || SOURCE_FILE.test(relative)
}

function flagGraphUpdate(root) {
  const out = path.join(root, 'graphify-out')
  const flag = path.join(out, '.needs_update')
  try {
    if (fs.lstatSync(out, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('图谱输出目录指向符号链接')
    fs.mkdirSync(out, { recursive: true })
    if (!fs.lstatSync(flag, { throwIfNoEntry: false })) fs.writeFileSync(flag, 'needs update\n', { flag: 'wx' })
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  scheduleGraphifyUpdate(root)
  return { ok: true, flagged: true }
}

export function markGraphifyNeedsUpdate(relPaths) {
  const root = canonicalRoot(loadWorkspace())
  if (!root) return { ok: false, error: '未选择工作区' }
  if (!(relPaths || []).some(p => shouldTrackPath(p) && isGraphSource(p))) return { ok: true, skipped: true }
  return flagGraphUpdate(root)
}

async function sourceSnapshot(root, isActive) {
  const snapshot = new Map()
  const folders = ['']
  while (folders.length && isActive()) {
    const directory = folders.pop()
    let entries
    try { entries = await fs.promises.readdir(path.join(root, directory), { withFileTypes: true }) }
    catch (error) {
      if (directory && error.code === 'ENOENT') continue
      throw error
    }
    const sources = []
    for (const entry of entries) {
      const relative = path.join(directory, entry.name)
      if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name)) folders.push(relative)
      else if (entry.isFile() && isGraphSource(relative)) sources.push(relative)
    }
    for (let start = 0; start < sources.length && isActive(); start += 64) {
      await Promise.all(sources.slice(start, start + 64).map(async relative => {
        try {
          const stat = await fs.promises.lstat(path.join(root, relative))
          if (stat.isFile()) snapshot.set(relative, `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`)
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
      }))
    }
  }
  return snapshot
}

export function watchWorkspaceGraph(workspace, { reconcile = true } = {}) {
  const root = canonicalRoot(workspace)
  if (root === workspaceWatcher?.root) return workspaceWatcher.ready
  clearTimeout(workspaceWatcher?.timer)
  workspaceWatcher = null
  if (!root) return Promise.resolve()
  const watcher = { root, timer: null, ready: null }
  workspaceWatcher = watcher
  let previous = null
  const isActive = () => workspaceWatcher === watcher
  const scan = async () => {
    try {
      const hasGraph = fs.existsSync(path.join(root, 'graphify-out', 'graph.json'))
      if (previous && !hasGraph && !updates.get(root)?.running) return
      const next = await sourceSnapshot(root, isActive)
      if (!isActive()) return
      const changed = previous
        ? previous.size !== next.size || [...next].some(([file, stamp]) => previous.get(file) !== stamp)
        : reconcile && hasGraph
      if (changed && (hasGraph || updates.get(root)?.running)) {
        const result = flagGraphUpdate(root)
        if (!result.ok) throw new Error(result.error)
      }
      previous = next
      if (watcherErrors.delete(root)) notifyGraphChanged(root)
    } catch (error) {
      if (isActive()) {
        const message = `无法检查工作区变更：${error.message}`
        if (watcherErrors.get(root) !== message) {
          watcherErrors.set(root, message)
          notifyGraphChanged(root)
        }
      }
    } finally {
      if (isActive()) {
        watcher.timer = setTimeout(() => void scan(), SCAN_INTERVAL_MS)
        watcher.timer.unref()
      }
    }
  }
  watcher.ready = scan()
  return watcher.ready
}
