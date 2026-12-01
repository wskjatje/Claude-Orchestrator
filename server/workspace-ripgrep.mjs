import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { loadWorkspace } from './store.mjs'

const execFileAsync = promisify(execFile)

/**
 * 依赖/缓存/构建产物目录：检索跳过它们，避免在大型工作区里把事件循环拖住。
 * 只排除通用目录，不排除 models/output/input 这类业务目录（用户可能在其中放代码）。
 */
const DEFAULT_EXCLUDES = [
  '!node_modules', '!**/node_modules/**',
  '!.git', '!**/.git/**',
  '!dist', '!**/dist/**', '!**/dist-electron/**',
  '!build', '!**/build/**',
  '!coverage', '!**/coverage/**',
  '!.venv', '!**/.venv/**', '!venv', '!**/venv/**', '!**/site-packages/**',
  '!__pycache__', '!**/__pycache__/**',
  '!.mypy_cache', '!**/.mypy_cache/**',
  '!.pytest_cache', '!**/.pytest_cache/**',
  '!.ruff_cache', '!**/.ruff_cache/**',
  '!.tox', '!**/.tox/**',
  '!.claudecode', '!**/.claudecode/**',
  '!graphify-out', '!**/graphify-out/**',
]

/** 单文件读取上限：权重/图片/大日志不参与内容检索。 */
const DEFAULT_MAX_FILE_SIZE = '2M'

async function runCapture(file, args, options) {
  try {
    const { stdout } = await execFileAsync(file, args, options)
    return { ok: true, stdout }
  } catch (error) {
    // 退出码 1 表示无匹配；其它情况可能是超时、部分输出或命令不存在。
    return {
      ok: false,
      status: error?.status,
      code: error?.code,
      killed: Boolean(error?.killed),
      stdout: typeof error?.stdout === 'string' ? error.stdout : '',
      message: error?.message || String(error),
    }
  }
}

/**
 * 工作区内内容检索（优先系统 rg，回落 grep）。异步执行，不阻塞事件循环。
 * @param {{
 *   query?: string,
 *   maxResults?: number,
 *   boostPaths?: string[],
 *   caseSensitive?: boolean,
 *   regex?: boolean,
 *   includeGlob?: string,
 *   excludeGlob?: string,
 *   expectedWorkspace?: string,
 * }} body
 * @returns {Promise<{ ok: boolean, hits: Array<{relPath: string, line: number, text: string}>, error?: string }>}
 */
export async function workspaceRipgrep(body) {
  const workspaceDir = loadWorkspace()
  if (!workspaceDir) return { ok: false, hits: [], error: '未选择工作区' }
  const query = String(body?.query || '').trim()
  if (!query || query.length < 2) return { ok: false, hits: [], error: '检索词过短' }
  const maxResults = Math.min(120, Math.max(1, Number(body?.maxResults) || 40))
  const root = path.resolve(workspaceDir)
  if (body?.expectedWorkspace && path.resolve(body.expectedWorkspace) !== root) {
    return { ok: false, hits: [], error: '任务工作区已切换。' }
  }
  const boostPaths = Array.isArray(body?.boostPaths)
    ? body.boostPaths.map((p) => String(p || '').replace(/\\/g, '/')).filter(Boolean)
    : []
  const caseSensitive = Boolean(body?.caseSensitive)
  const useRegex = Boolean(body?.regex)
  const includeGlob = String(body?.includeGlob || '').trim()
  const excludeGlob = String(body?.excludeGlob || '').trim()

  const hits = []
  const pushLine = (line) => {
    // path:line:text
    const m = line.match(/^([^:]+):(\d+):(.*)$/)
    if (!m) return
    let rel = m[1].replace(/\\/g, '/')
    if (path.isAbsolute(rel)) {
      rel = path.relative(root, rel).replace(/\\/g, '/')
    }
    if (!rel || rel.includes('..')) return
    hits.push({
      relPath: rel,
      line: Number(m[2]) || 1,
      text: String(m[3] || '').slice(0, 240),
    })
  }

  const globs = [...DEFAULT_EXCLUDES]
  if (includeGlob) globs.push(includeGlob)
  if (excludeGlob) globs.push(excludeGlob.startsWith('!') ? excludeGlob : `!${excludeGlob}`)

  const commonArgs = [
    '--line-number',
    '--no-heading',
    '--color',
    'never',
    '--max-count',
    '5',
    '--max-filesize',
    DEFAULT_MAX_FILE_SIZE,
  ]
  if (!caseSensitive) commonArgs.push('--ignore-case')
  if (!useRegex) commonArgs.push('--fixed-strings')
  for (const g of globs) {
    commonArgs.push('-g', g)
  }
  commonArgs.push('-e', query, '.')

  const rg = await runCapture('rg', commonArgs, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    timeout: 15_000,
    windowsHide: true,
  })
  const collect = (stdout) => {
    for (const line of String(stdout || '').split('\n')) {
      if (!line.trim()) continue
      pushLine(line)
      if (hits.length >= maxResults) break
    }
  }
  if (rg.ok) {
    collect(rg.stdout)
    return { ok: true, hits: rankHits(hits, query, boostPaths) }
  }
  // 空结果（exit 1）是正常情况。
  if (rg.status === 1) return { ok: true, hits: [] }
  if (rg.stdout.trim()) collect(rg.stdout)
  if (rg.code !== 'ENOENT') {
    return { ok: false, hits: rankHits(hits, query, boostPaths), error: rg.message || '检索失败' }
  }

  // 回落 grep -R（选项支持有限）
  const grepArgs = [
    '-RIn',
    '--exclude-dir=node_modules',
    '--exclude-dir=.git',
    '--exclude-dir=dist',
    '--exclude-dir=.venv',
    '--exclude-dir=venv',
    '--exclude-dir=site-packages',
    '--exclude-dir=__pycache__',
    '--exclude-dir=.claudecode',
    '--exclude-dir=graphify-out',
    '-m',
    '5',
  ]
  if (!caseSensitive) grepArgs.push('-i')
  if (!useRegex) grepArgs.push('-F')
  grepArgs.push('-e', query, '.')
  const grep = await runCapture('grep', grepArgs, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    timeout: 15_000,
    windowsHide: true,
  })
  if (grep.ok) collect(grep.stdout)
  else if (grep.status === 1) return { ok: true, hits: [] }
  else if (grep.stdout.trim()) collect(grep.stdout)
  if (!grep.ok && grep.status !== 1 && !grep.stdout.trim()) {
    return { ok: false, hits: [], error: grep.message || '检索失败' }
  }
  let filtered = hits
  if (includeGlob) {
    const re = globToRegExp(includeGlob)
    filtered = filtered.filter((h) => re.test(h.relPath))
  }
  if (excludeGlob) {
    const re = globToRegExp(excludeGlob.replace(/^!/, ''))
    filtered = filtered.filter((h) => !re.test(h.relPath))
  }
  return { ok: true, hits: rankHits(filtered, query, boostPaths) }
}

function globToRegExp(glob) {
  const s = String(glob || '')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '§§')
    .replace(/\*/g, '[^/]*')
    .replace(/§§/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${s}$`, 'i')
}

/** 简单相关性：路径/文本命中 + 打开文件加权（「相关文件优先」） */
function rankHits(hits, query, boostPaths) {
  const q = String(query || '').toLowerCase()
  const boost = new Set((boostPaths || []).map((p) => p.replace(/\\/g, '/')))
  const scored = hits.map((h, i) => {
    const pathLow = h.relPath.toLowerCase()
    const textLow = String(h.text || '').toLowerCase()
    let score = 0
    if (pathLow.includes(q)) score += 4
    if (textLow.includes(q)) score += 2
    for (const tok of q.split(/[^a-z0-9_\u4e00-\u9fff]+/).filter((t) => t.length >= 2)) {
      if (pathLow.includes(tok)) score += 1.5
      if (textLow.includes(tok)) score += 1
    }
    if (boost.has(h.relPath) || [...boost].some((b) => h.relPath.endsWith('/' + b) || b.endsWith('/' + h.relPath))) {
      score += 5
    }
    return { h, score, i }
  })
  scored.sort((a, b) => b.score - a.score || a.i - b.i)
  return scored.map((x) => x.h)
}
