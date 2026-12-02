/**
 * Host 侧 Agent 工具环。
 * 工具：code_search / read_file / search_replace / write_file / run_command / run_tests / get_diagnostics / git_status
 * 决策后端：云端 OpenAI 兼容 tools（优先）→ Ollama /api/chat
 * 写盘受 interaction-mode 约束；禁止「只口述不调工具」；写盘后强制验证。
 */
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { createRequire } from 'node:module'
import { loadChatSettings, loadWorkspace } from './store.mjs'
import { searchCodeIndex } from './code-index.mjs'
import { workspaceRipgrep } from './workspace-ripgrep.mjs'
import { workspaceGraphifyQuery } from './workspace-graphify-query.mjs'
import {
  workspaceRunCommand,
  workspaceRunTests,
  abortWorkspaceRunCommand,
} from './workspace-run-command.mjs'
import { updateCodeIndexForFiles } from './code-index.mjs'
import { markGraphifyNeedsUpdate } from './ensure-graphify.mjs'
import { lintWorkspaceFiles } from './workspace-lint.mjs'
import {
  maybeOffloadToolResult,
  clearStaleToolResults,
  stringifyToolResult,
  TOOL_RESULT_KEEP_RECENT,
} from './context-tool-results.mjs'
import { compactMessagesIfNeeded, slimPriorMessagesForApi } from './session-compact.mjs'
import {
  listOllamaModelsWithCapabilities,
  resolveModelCapabilities,
} from './model-capabilities.mjs'
import { TOOLS, TOOL_SCHEMAS, TOOL_NAMES } from './tool-registry.mjs'
import agentResultPresentation from './agent-result-presentation.cjs'
import projectPreview from './project-preview.cjs'

const { agentResultMarkdown } = agentResultPresentation
import { getNativeModelAdapter } from './model-adapters.mjs'
import { shouldUseAnthropicPromptCache } from './prompt-cache.mjs'
import { buildHostSystemPrompt } from './host-system-prompt.mjs'
import {
  HOST_MAX_TURNS,
  HOST_VERIFY_EXTRA_TURNS,
  DEFAULT_RESPONSE_HEADERS_TIMEOUT_MS,
  DEFAULT_LOCAL_RESPONSE_HEADERS_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  LOCAL_AGENT_NUM_CTX,
  LOCAL_DIRECT_NUM_CTX,
  resolvePriorBudget,
} from '../shared/context-budget.mjs'
import { DEFAULT_OLLAMA_BASE } from '../shared/defaults.mjs'
import { PROJECT_DATA_DIR } from './paths.mjs'
import { connectHostMcpRuntime, resolveHostMcpScope } from './host-mcp-runtime.mjs'
import { buildRepositoryMap } from './repository-map.mjs'
import { estimateUsageCostUsd } from './token-pricing.mjs'
import { createTaskProgressLedger } from './task-progress.mjs'
import { classifyFailure, failureSummary } from './failure-taxonomy.mjs'

const require = createRequire(import.meta.url)
const cloudProviders = require('./cloud-providers.cjs')
const projectLogs = require('./project-logs.cjs')
const toolCallProtocol = require('../shared/tool-call-protocol.cjs')
const { applyUnifiedPatch } = require('./edit-patch.cjs')
const { stripWorkspaceWriteFencesForDisplay } = require('./workspace-write.cjs')
const {
  contentFingerprint,
  resolveSafeWorkspacePath,
  applyTextEdit,
  rollbackTextEdits,
} = require('./edit-engine.cjs')
const {
  finalizeTargetedWorkspaceCheckpoint,
  loadWorkspaceCheckpoint,
  saveWorkspaceCheckpoint,
} = require('./workspace-checkpoint.cjs')

const MAX_TURNS = HOST_MAX_TURNS
const VERIFY_EXTRA_TURNS = HOST_VERIFY_EXTRA_TURNS
const TOOL_NUDGE_MAX = 2
const VERIFY_REPAIR_MAX = 3
const DEFERRED_CONTINUE_MAX = 6
const LOCAL_TIMEOUT_RECOVERY_MAX = 2
const WORK_PROGRESS_MAX_TURNS = MAX_TURNS + VERIFY_EXTRA_TURNS * 6
const HOST_MUTATION_TOOLS = new Set([
  'search_replace', 'write_file', 'apply_patch', 'multi_edit', 'move_file', 'delete_file',
])
const ASK_BLOCKED_TOOLS = new Set([
  ...HOST_MUTATION_TOOLS,
  'todo_write',
  'run_command',
  'run_tests',
  'run_project',
])

export function isHostMutationTool(name) {
  return HOST_MUTATION_TOOLS.has(String(name || ''))
}

/** Ask 在协议层只获得读取/检索工具；不能依靠提示词阻止写入。 */
export function hostToolsForMode(mode, tools = TOOLS) {
  if (mode === 'ask') return tools.filter((tool) => !ASK_BLOCKED_TOOLS.has(tool?.function?.name))
  if (mode === 'plan' || mode === 'propose') {
    return tools.filter((tool) => !['run_command', 'run_tests', 'run_project', 'move_file', 'delete_file'].includes(tool?.function?.name))
  }
  return tools.filter((tool) => tool?.function?.name !== 'propose_plan')
}

function mutationPaths(call) {
  const args = call?.args || {}
  if (call?.name === 'move_file') return [args.from, args.to]
  if (call?.name === 'multi_edit') return (Array.isArray(args.edits) ? args.edits : []).map((item) => item?.path)
  return [args.path]
}

function normalizeTodoPlan(items) {
  const list = Array.isArray(items) ? items.slice(0, 50) : []
  const normalized = list.map((item) => ({
    id: String(item?.id || '').trim(),
    title: String(item?.title || '').trim().slice(0, 300),
    status: String(item?.status || ''),
  }))
  if (
    normalized.some((item) => !item.id || !item.title || !['pending', 'in_progress', 'completed'].includes(item.status))
  ) {
    return { ok: false, error: '待办需要编号和有效状态（pending、in_progress、completed），新步骤还需要标题。' }
  }
  if (new Set(normalized.map((item) => item.id)).size !== normalized.length) {
    return { ok: false, error: 'todo ids must be unique' }
  }
  if (normalized.filter((item) => item.status === 'in_progress').length > 1) {
    return { ok: false, error: '只能有一个进行中的步骤。切换步骤时请在同一次调用中更新前后两项，并保留原待办。' }
  }
  return { ok: true, items: normalized }
}

export function plannedTurnLimit(current, todoCount) {
  const count = Math.max(0, Math.floor(Number(todoCount) || 0))
  if (count < 5) return current
  return Math.min(MAX_TURNS + VERIFY_EXTRA_TURNS * 6, Math.max(current, count * 6 + 4))
}

/**
 * 工具结果保留条数：与模型真实上下文一起缩放，而不是所有模型都固定 6 条。
 * 大窗口模型保留更多旧证据，避免每轮清空后反复重读同一文件、耗尽工具轮次。
 */
export function toolResultKeepForContext(contextLength, backendKind) {
  const ctx = Number(contextLength) || 0
  if (ctx <= 0) return TOOL_RESULT_KEEP_RECENT
  if (backendKind === 'ollama' && ctx <= LOCAL_AGENT_NUM_CTX) return 4
  return Math.min(24, Math.max(TOOL_RESULT_KEEP_RECENT, Math.floor(ctx / 8000) + 2))
}

export function evaluateTurnBudget({ totalTokens, costUsd, tokenLimit, costLimitUsd }) {
  const tokens = Math.max(0, Number(totalTokens) || 0)
  const cost = Math.max(0, Number(costUsd) || 0)
  const maxTokens = Math.max(0, Math.floor(Number(tokenLimit) || 0))
  const maxCost = Math.max(0, Number(costLimitUsd) || 0)
  if (maxTokens > 0 && tokens >= maxTokens) {
    return {
      exceeded: true,
      type: 'token',
      message: `本轮已达到 token 上限 ${maxTokens}（当前 ${tokens}），已停止继续调用模型。`,
    }
  }
  if (maxCost > 0 && cost >= maxCost) {
    return {
      exceeded: true,
      type: 'cost',
      message: `本轮预估费用已达到 $${maxCost.toFixed(4)} 上限（当前约 $${cost.toFixed(4)}），已停止继续调用模型。`,
    }
  }
  return { exceeded: false, type: null, message: '' }
}

export function isModelTimeoutError(error) {
  const message = String(error instanceof Error ? error.message : error || '').toLowerCase()
  const name = String(error instanceof Error ? error.name : '').toLowerCase()
  if (name === 'timeouterror' || /timeout|timed out|超时|stream idle|connect timeout/.test(message)) {
    return true
  }
  const cause = error instanceof Error ? error.cause : null
  if (cause && cause !== error) return isModelTimeoutError(cause)
  return false
}

function rethrowStreamAbort(signal, error) {
  if (signal?.aborted && isModelTimeoutError(signal.reason)) {
    throw signal.reason
  }
  throw error
}

/**
 * 等待响应头和读取流分别计时，流式读取每收到一块数据就重新计时。
 * fetch 在响应头到达时返回，此前包含连接、排队和模型处理输入的时间。
 */
export function createModelResponseDeadline({
  parent = null,
  headersTimeoutMs = DEFAULT_RESPONSE_HEADERS_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS,
} = {}) {
  const controller = new AbortController()
  let headersTimer = null
  let idleTimer = null
  let phase = 'headers'
  let disposed = false
  const startedAt = Date.now()
  let headersAt = null
  let lastActivityAt = null

  const clearTimers = () => {
    if (headersTimer) {
      clearTimeout(headersTimer)
      headersTimer = null
    }
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  /** 供失败记录区分“模型没加载完 / 没首响应 / 流式卡住”。 */
  const timings = () => ({
    phase,
    headersMs: headersAt == null ? null : Math.max(0, headersAt - startedAt),
    idleMs: lastActivityAt == null ? null : Math.max(0, Date.now() - lastActivityAt),
    elapsedMs: Math.max(0, Date.now() - startedAt),
    headersTimeoutMs,
    idleTimeoutMs,
  })

  const abortWith = (reason) => {
    if (disposed || controller.signal.aborted) return
    clearTimers()
    const err =
      reason instanceof Error
        ? reason
        : new DOMException(String(reason || 'timeout'), 'TimeoutError')
    try { err.modelTimings = timings() } catch {
      /* Error 对象可能被冻结；计时不应阻断中止 */
    }
    try {
      controller.abort(err)
    } catch {
      /* ignore */
    }
  }

  const armIdle = () => {
    if (disposed || phase !== 'stream') return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(
      () => abortWith(new DOMException('Stream idle timeout', 'TimeoutError')),
      Math.max(1, Number(idleTimeoutMs) || DEFAULT_STREAM_IDLE_TIMEOUT_MS),
    )
  }

  headersTimer = setTimeout(
    () => abortWith(new DOMException('等待模型响应头超时', 'TimeoutError')),
    headersTimeoutMs,
  )

  const onParentAbort = () => {
    abortWith(parent?.reason || new DOMException('The operation was aborted', 'AbortError'))
  }
  if (parent) {
    if (parent.aborted) onParentAbort()
    else parent.addEventListener('abort', onParentAbort, { once: true })
  }

  return {
    signal: controller.signal,
    markHeadersReceived() {
      if (disposed || controller.signal.aborted || phase !== 'headers') return
      phase = 'stream'
      headersAt = Date.now()
      lastActivityAt = headersAt
      clearTimers()
      armIdle()
    },
    touch() {
      if (controller.signal.aborted) return
      lastActivityAt = Date.now()
      armIdle()
    },
    timings,
    dispose() {
      disposed = true
      clearTimers()
      if (parent) parent.removeEventListener('abort', onParentAbort)
    },
  }
}

const SEMANTIC_INTENT_LABELS = new Set(['CHAT', 'READONLY', 'WRITE', 'RUN', 'CONTINUE', 'TOOL'])

/** 解析模型意图协议。只接受单个标准标签，不从解释文本里猜结果。 */
export function parseSemanticIntentLabel(content) {
  const normalized = String(content || '')
    .trim()
    .replace(/^```(?:text)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()
    .toUpperCase()
  return SEMANTIC_INTENT_LABELS.has(normalized) ? normalized.toLowerCase() : null
}

/** @type {Map<string, { cancelled: boolean, controller: AbortController, cancelSource: string }>} */
const activeHost = new Map()

export function abortHostAgent(requestId, { source = '' } = {}) {
  const id = String(requestId || '').trim()
  const st = id ? activeHost.get(id) : null
  if (st) {
    st.cancelled = true
    st.cancelSource = String(source || '')
    st.controller.abort(new Error('用户已停止本轮'))
    try {
      projectLogs.appendLogEntry({
        source: 'event',
        level: 'WARN',
        message: 'agent-turn cancel requested',
        meta: { cancelSource: st.cancelSource },
      })
    } catch {
      // 取消日志失败不得阻塞显式停止。
    }
  }
  try {
    abortWorkspaceRunCommand(id)
  } catch {
    /* ignore */
  }
  return { ok: Boolean(st) }
}

function readInteractionMode(root) {
  try {
    const p = path.join(root, '.claudecode', 'interaction-mode.json')
    if (!fs.existsSync(p)) return 'agent'
    const j = JSON.parse(fs.readFileSync(p, 'utf8'))
    const m = String(j?.mode || 'agent').toLowerCase()
    if (m === 'ask' || m === 'plan' || m === 'propose' || m === 'manual') {
      return m === 'manual' || m === 'propose' ? 'plan' : m
    }
    return 'agent'
  } catch {
    return 'agent'
  }
}

/**
 * 只识别“整条助手正文就是工具调用 JSON”的协议误用。
 * 这里不执行 JSON，也不根据用户措辞猜意图；只要求模型改用本轮已提供的原生 tool_calls。
 */
export function serializedNativeToolCallName(text, allowedToolNames = []) {
  const raw = String(text || '').trim()
  if (!raw) return ''
  const fenced = raw.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i)
  const candidate = fenced ? fenced[1].trim() : raw
  if (!candidate.startsWith('{') || !candidate.endsWith('}')) return ''
  try {
    const parsed = JSON.parse(candidate)
    const name = String(parsed?.name || parsed?.function?.name || '').trim()
    const allowed = new Set((allowedToolNames || []).map((value) => String(value || '').trim()))
    return name && allowed.has(name) ? name : ''
  } catch {
    return ''
  }
}

/**
 * code_search 的结构检索可能为空，而语义索引仍能找到真实引用文件。
 * 任务闭合必须保留两类落点，但在要求修改前仍会读取文件并校验旧引用是否真实存在。
 */
export function codeSearchResultPaths(result) {
  const values = [
    ...(Array.isArray(result?.files) ? result.files : []),
    ...(Array.isArray(result?.ripgrep) ? result.ripgrep : []),
    ...(Array.isArray(result?.semantic) ? result.semantic : []),
    ...(Array.isArray(result?.graph?.files) ? result.graph.files : []),
  ]
  return [...new Set(values.map((hit) => {
    const raw = typeof hit === 'string' ? hit : String(hit?.relPath || hit?.path || hit?.file || '')
    return raw.replace(/^\.\//, '').replace(/\\/g, '/')
  }).filter(Boolean))]
}

/** 只有真正的测试/构建/静态检查命令，或用户明确要求的原命令，才能决定写入事务成败。 */
export function isVerificationCommand(command, userLine = '') {
  const cmd = String(command || '').trim()
  if (!cmd) return false
  if (/(?:^|\s)--(?:collect-only|co|dry-run|listTests)(?:=|\s|$)/i.test(cmd)) return false
  if (
    /^(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+(?:test|build|lint|typecheck|check))\b/i.test(cmd) ||
    /^(?:node\s+(?:--test\b|[^\s]*test[^\s]*\.m?js\b)|pytest\b|python(?:3(?:\.\d+)?)?\s+-m\s+pytest\b|cargo\s+test\b|go\s+test\b|(?:\.\/)?mvnw?\s+test\b|(?:\.\/)?gradlew?\s+test\b|make\s+test\b|npx\s+(?:vitest|jest|mocha|tsc|eslint|pyright)\b|tsc\b|eslint\b|pyright\b)/i.test(cmd)
  ) {
    return true
  }
  const line = String(userLine || '')
  return line.includes(cmd) && /(?:运行|执行|测试|验证|\brun\b|\btest\b|\bverify\b)/i.test(line)
}

/** 推销未请求的下一步 / P2 */
export function looksLikeUpsell(text) {
  return /下一步|后续可|建议继续|还可以做|未完成任务|Remaining|next\s*steps?|P2\s*[:：]|待办\s*P2/i.test(
    String(text || ''),
  )
}

/**
 * 模型只口述「接下来要用某工具」却未发出原生 tool_calls。
 * 典型：只说「接下来我将使用 code_search…」然后整轮成功收尾。
 */
export function looksLikeDeferredToolPlan(text) {
  const t = String(text || '').trim()
  if (!t) return false
  const mentionsTool =
    /\b(code_search|read_file|list_dir|glob|search_replace|write_file|run_tests|run_command|get_diagnostics|git_status|todo_write|multi_edit|apply_patch)\b/i.test(
      t,
    ) || /(?:调用|使用|跑|执行)\s*(?:工具|检索|搜索|读取)/i.test(t)
  if (!mentionsTool) return false
  return /接下来(?:我将|我会|我要|将|会)?|我将(?:会)?(?:使用|调用|先|通过)|我会(?:使用|调用|先|通过)|先(?:用|通过|调用)|稍后|随后|然后再|再来|准备(?:使用|调用)|让我(?:先|接下来)|will (?:now |next )?use|I(?:'ll| will) (?:now |next )?(?:use|call|run|search|read)|let me (?:first |next )?(?:use|call|search|read|look)/i.test(
    t,
  )
}

/**
 * 探索阶段禁止用 grep/rg/find 检索（应 code_search）。
 * 写盘后的核对性 grep（确认旧符号已删除）允许。
 * @param {string} cmd
 * @param {{ writtenPaths?: Set<string> | string[] }} [ctx]
 */
export function isShellSearchThatShouldUseCodeSearch(cmd, ctx) {
  const c = String(cmd || '').trim()
  if (!c) return false
  const written =
    ctx?.writtenPaths instanceof Set
      ? ctx.writtenPaths.size
      : Array.isArray(ctx?.writtenPaths)
        ? ctx.writtenPaths.length
        : 0
  // 已写盘后的核对 grep/rg 允许（非探索）
  if (
    written > 0 &&
    /^(grep|egrep|fgrep|rg)\b/i.test(c) &&
    !/\bfind\b/i.test(c)
  ) {
    return false
  }
  if (/^(grep|egrep|fgrep|rg|ag|ack)(\s|$)/i.test(c)) return true
  if (/\bgrep\s+-[A-Za-z0-9]*[rR]/i.test(c)) return true
  if (/^(find)\s+.+\s+-name\b/i.test(c)) return true
  return false
}

/** 长过程说明压进 thinking，流式只露短句 */
export function compressThoughtForStream(thought) {
  const t = String(thought || '').trim()
  if (!t) return ''
  const lines = t.split('\n').filter((l) => l.trim())
  if (t.length <= 140 && lines.length <= 2) return `${t}\n`
  return `\n<thinking>\n${t.slice(0, 2500)}\n</thinking>\n`
}

const FENCE_RE = /```[\w.+-]*\s*\n([\s\S]*?)```/g

/** 行数 ≥ minLines 的代码围栏数量 */
export function countLargeCodeFences(text, minLines = 12) {
  const t = String(text || '')
  let n = 0
  FENCE_RE.lastIndex = 0
  let m
  while ((m = FENCE_RE.exec(t)) !== null) {
    if (String(m[1] || '').split('\n').length >= minLines) n += 1
  }
  return n
}

/** 去掉大段代码围栏（整文件刷屏）；保留短片段 */
export function stripLargeCodeFences(text, minLines = 8) {
  const t = String(text || '')
  if (!t) return t
  const out = t.replace(/```[\w.+-]*\s*\n([\s\S]*?)```/g, (block, inner) => {
    if (String(inner || '').split('\n').length >= minLines) return ''
    return block
  })
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

/** 去掉推销段落后的紧凑收尾 */
export function stripUpsellParagraphs(text) {
  return String(text || '')
    .split('\n')
    .filter((line) => !looksLikeUpsell(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * @param {{
 *   writtenPaths?: string[],
 *   verified?: boolean,
 *   content?: string,
 *   toolTrace?: Array<{ tool?: string, detail?: string, path?: string }>,
 * }} opts
 */
/** Host 工具名 → 轨迹展示名 */
function agentTraceToolLabel(raw) {
  const n = String(raw || '').trim()
  const map = {
    read_file: 'Read',
    list_dir: 'List',
    glob: 'Glob',
    write_file: 'Write',
    search_replace: 'Edit',
    apply_patch: 'Edit',
    multi_edit: 'Edit',
    move_file: 'Move',
    delete_file: 'Delete',
    todo_write: 'Todo',
    code_search: 'Search',
    run_command: 'Bash',
    run_tests: 'Bash',
    get_diagnostics: 'Diagnostics',
    git_status: 'Bash',
  }
  return map[n] || n
}

function extractToolDetail(args) {
  if (!args || typeof args !== 'object') return ''
  const raw =
    args.path ||
    args.file_path ||
    args.query ||
    args.command ||
    args.pattern ||
    ''
  return String(raw || '').trim().slice(0, 120)
}

function globPatternToRegExp(pattern) {
  const value = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '')
  let source = '^'
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (char === '*' && value[index + 1] === '*') {
      if (value[index + 2] === '/') {
        source += '(?:.*/)?'
        index += 2
      } else {
        source += '.*'
        index += 1
      }
    } else if (char === '*') source += '[^/]*'
    else if (char === '?') source += '[^/]'
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`${source}$`)
}

/**
 * Host Agent 最终正文：完整工具轨迹 + 模型收尾（不截断、不用摘要覆盖过程）。
 */
export function buildHostAgentDisplayContent(opts) {
  const paths = Array.isArray(opts.writtenPaths) ? opts.writtenPaths : []
  const raw = String(opts.content || '')
  const seen = new Set()
  const trails = []
  const pushTrail = (line) => {
    const t = String(line || '').trim()
    if (!t || seen.has(t)) return
    seen.add(t)
    trails.push(t)
  }
  for (const l of raw.split('\n')) {
    if (/^⋯\s+\S+/.test(l.trim())) pushTrail(l.trim())
  }
  for (const t of Array.isArray(opts.toolTrace) ? opts.toolTrace : []) {
    const tool = agentTraceToolLabel(t?.tool)
    if (!tool) continue
    const detail = String(t?.detail || t?.path || extractToolDetail(t?.args) || '').trim()
    pushTrail(detail ? `⋯ ${tool} · ${detail}` : `⋯ ${tool}`)
  }
  for (const p of paths) {
    pushTrail(`⋯ Edit · ${p}`)
  }
  // 模型收尾：去掉已在轨迹里的行与推销，保留自然语言
  let prose = raw
    .split('\n')
    .filter((l) => {
      const t = l.trim()
      if (!t) return true
      if (/^⋯\s+\S+/.test(t)) return false
      if (/^（执行[：:]/.test(t) || /^Host Agent/.test(t)) return false
      if (/下一步|后续可|建议继续|还可以做|P2\s*[:：]|next\s*steps?/i.test(t)) return false
      return true
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!prose) {
    const pass = raw.match(/(\d+)\s+passed/i)?.[1]
    if (opts.verified || pass) {
      prose = pass ? `测试 ${pass} passed。` : '测试已通过。'
    }
  }
  return [...trails, ...(trails.length ? [''] : []), prose].join('\n')
}

/** @deprecated 兼容旧名；勿再用于截断过程 */
export function buildCompactAgentSummary(opts) {
  return buildHostAgentDisplayContent(opts)
}

/**
 * @param {string} content
 * @param {string} oldStr
 * @param {string} newStr
 * @param {boolean} replaceAll
 */
export function applySearchReplace(content, oldStr, newStr, replaceAll) {
  const oldS = String(oldStr ?? '')
  const newS = String(newStr ?? '')
  if (!oldS) return { ok: false, error: 'empty old_string' }
  if (content.includes(oldS)) {
    if (replaceAll) {
      return {
        ok: true,
        content: content.split(oldS).join(newS),
        replacements: content.split(oldS).length - 1,
        strategy: 'exact',
      }
    }
    const i = content.indexOf(oldS)
    const j = content.indexOf(oldS, i + oldS.length)
    if (j !== -1) {
      return { ok: false, error: 'old_string not unique; pass replaceAll=true or enlarge old_string' }
    }
    return {
      ok: true,
      content: content.slice(0, i) + newS + content.slice(i + oldS.length),
      replacements: 1,
      strategy: 'exact',
    }
  }

  // 模型可能直接复制 read_file 的“行号 │ 代码”。只剥离明确的读取 gutter，
  // 不进行任意字符模糊匹配；新旧文本同步处理，避免把行号写回源码。
  const stripReadGutters = (value) => String(value || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\d+\s*[│|]\s?/, ''))
    .join('\n')
  const gutterlessOld = stripReadGutters(oldS)
  if (gutterlessOld && gutterlessOld !== oldS) {
    const gutterResult = applySearchReplace(
      content,
      gutterlessOld,
      stripReadGutters(newS),
      replaceAll,
    )
    if (gutterResult.ok) {
      return {
        ...gutterResult,
        strategy: `read-gutter-${gutterResult.strategy}`,
      }
    }
  }

  // 部分本地模型会在工具参数中把 JS 模板占位符 `${name}` 损坏为 `$ name`。
  // 仅当新旧占位符变量序列完全一致且内容候选唯一时修复，并复用文件中的合法语法。
  const templateTokenRe = /\$\s*(?:\{\s*)?([A-Za-z_$][\w$]*)(?:\s*\})?/g
  const splitTemplateish = (value) => {
    const text = String(value || '')
    const literals = []
    const names = []
    let cursor = 0
    templateTokenRe.lastIndex = 0
    for (let match = templateTokenRe.exec(text); match; match = templateTokenRe.exec(text)) {
      literals.push(text.slice(cursor, match.index))
      names.push(match[1])
      cursor = match.index + match[0].length
    }
    literals.push(text.slice(cursor))
    return { literals, names }
  }
  const oldTemplate = splitTemplateish(oldS)
  const newTemplate = splitTemplateish(newS)
  if (
    oldTemplate.names.length > 0 &&
    oldTemplate.names.length === newTemplate.names.length &&
    oldTemplate.names.every((name, index) => name === newTemplate.names[index])
  ) {
    const escapeRegex = (value) => String(value || '')
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\s+/g, '\\s+')
    let source = ''
    for (let index = 0; index < oldTemplate.names.length; index += 1) {
      source += escapeRegex(oldTemplate.literals[index])
      source += `(\\$\\s*(?:\\{\\s*)?${escapeRegex(oldTemplate.names[index])}(?:\\s*\\})?)`
    }
    source += escapeRegex(oldTemplate.literals[oldTemplate.literals.length - 1])
    const templateRegex = new RegExp(source, 'g')
    const templateMatches = [...content.matchAll(templateRegex)]
    if (templateMatches.length && (replaceAll || templateMatches.length === 1)) {
      const selected = replaceAll ? templateMatches : [templateMatches[0]]
      let output = content
      for (const match of [...selected].reverse()) {
        let replacement = ''
        for (let index = 0; index < newTemplate.names.length; index += 1) {
          replacement += newTemplate.literals[index]
          replacement += match[index + 1]
        }
        replacement += newTemplate.literals[newTemplate.literals.length - 1]
        output = output.slice(0, match.index) + replacement + output.slice(match.index + match[0].length)
      }
      return {
        ok: true,
        content: output,
        replacements: selected.length,
        strategy: 'template-placeholder',
      }
    }
    if (templateMatches.length > 1) {
      return {
        ok: false,
        error: 'old_string template-placeholder match is not unique; enlarge old_string',
      }
    }
  }

  // Cursor 式第二级回退：仅放宽空格/缩进/换行，不做字符级模糊猜测。
  const normalizedOld = oldS.trim().replace(/\s+/g, ' ')
  const normalized = []
  const starts = []
  const ends = []
  let inWhitespace = false
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index]
    if (/\s/.test(char)) {
      if (!normalized.length) continue
      if (!inWhitespace) {
        normalized.push(' ')
        starts.push(index)
        ends.push(index + 1)
        inWhitespace = true
      } else {
        ends[ends.length - 1] = index + 1
      }
      continue
    }
    normalized.push(char)
    starts.push(index)
    ends.push(index + 1)
    inWhitespace = false
  }
  if (normalized[normalized.length - 1] === ' ') {
    normalized.pop()
    starts.pop()
    ends.pop()
  }
  const normalizedContent = normalized.join('')
  const matches = []
  if (normalizedOld) {
    let from = 0
    while (from <= normalizedContent.length - normalizedOld.length) {
      const found = normalizedContent.indexOf(normalizedOld, from)
      if (found < 0) break
      matches.push({
        start: starts[found],
        end: ends[found + normalizedOld.length - 1],
      })
      from = found + normalizedOld.length
    }
  }
  if (matches.length && (replaceAll || matches.length === 1)) {
    let output = content
    const selected = replaceAll ? matches : [matches[0]]
    for (const match of [...selected].reverse()) {
      output = output.slice(0, match.start) + newS + output.slice(match.end)
    }
    return {
      ok: true,
      content: output,
      replacements: selected.length,
      strategy: 'whitespace-normalized',
    }
  }

  if (matches.length > 1) {
    return {
      ok: false,
      error: 'old_string whitespace-normalized match is not unique; enlarge old_string',
      candidates: matches.slice(0, 5),
    }
  }

  // 第三级回退：长代码块允许“首尾行锚定 + 中间至多一行漂移”。
  // 只接受唯一高置信窗口，避免像普通模糊替换一样误改相似函数。
  const normalizeLine = (line) => String(line || '').trim().replace(/\s+/g, ' ')
  const oldLines = oldS.replace(/\r\n/g, '\n').split('\n')
  const contentLines = content.replace(/\r\n/g, '\n').split('\n')
  if (oldLines.length >= 3 && contentLines.length >= oldLines.length) {
    const wanted = oldLines.map(normalizeLine)
    const anchored = []
    for (let line = 0; line <= contentLines.length - wanted.length; line += 1) {
      const window = contentLines.slice(line, line + wanted.length).map(normalizeLine)
      if (window[0] !== wanted[0] || window[window.length - 1] !== wanted[wanted.length - 1]) {
        continue
      }
      const equalCount = window.reduce(
        (count, value, index) => count + (value === wanted[index] ? 1 : 0),
        0,
      )
      if (equalCount < wanted.length - 1) continue
      const start = contentLines.slice(0, line).reduce((sum, value) => sum + value.length + 1, 0)
      const span = contentLines
        .slice(line, line + wanted.length)
        .reduce((sum, value, index) => sum + value.length + (index ? 1 : 0), 0)
      anchored.push({ start, end: start + span, line: line + 1, equalCount })
    }
    if (anchored.length === 1) {
      const match = anchored[0]
      return {
        ok: true,
        content: content.slice(0, match.start) + newS + content.slice(match.end),
        replacements: 1,
        strategy: 'line-anchor',
        anchorLine: match.line,
      }
    }
    if (anchored.length > 1) {
      return {
        ok: false,
        error: 'old_string line-anchor match is not unique; enlarge old_string',
        candidates: anchored.slice(0, 5).map((item) => ({ line: item.line })),
      }
    }
  }
  const firstAnchor = oldS.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || ''
  const lines = content.split(/\r?\n/)
  const anchorLine = firstAnchor
    ? lines.findIndex((line) => line.includes(firstAnchor) || firstAnchor.includes(line.trim()))
    : -1
  const nearest = anchorLine >= 0
    ? lines.slice(Math.max(0, anchorLine - 2), anchorLine + 3).join('\n').slice(0, 1200)
    : ''
  // 严格幂等：old 已不在、new 精确存在（非 replaceAll 还要求唯一）→ 已应用，不写盘、不报失败
  if (newS && newS !== oldS && !content.includes(oldS) && content.includes(newS)) {
    if (replaceAll) {
      return {
        ok: true,
        content,
        replacements: 0,
        strategy: 'already_applied',
        already_applied: true,
      }
    }
    const first = content.indexOf(newS)
    if (content.indexOf(newS, first + newS.length) === -1) {
      return {
        ok: true,
        content,
        replacements: 0,
        strategy: 'already_applied',
        already_applied: true,
      }
    }
  }

  return {
    ok: false,
    error: nearest
      ? `old_string not found; nearest lines around ${anchorLine + 1}:\n${nearest}`
      : 'old_string not found',
  }
}

async function collectDiagnostics(paths, writtenPaths) {
  const list = (paths?.length ? paths : [...writtenPaths])
    .map((p) => String(p || '').replace(/\\/g, '/'))
    .filter(Boolean)
    .slice(0, 40)
  if (!list.length) return { ok: true, problems: [], note: 'no paths' }
  const r = await lintWorkspaceFiles(list, { mode: 'open' })
  const problems = (r.problems || []).slice(0, 40).map((p) => ({
    path: p.relPath,
    line: p.line,
    severity: p.severity,
    message: p.message,
    rule: p.rule || undefined,
  }))
  return { ok: Boolean(r.ok), problems, error: r.error }
}

const HOST_PATCH_PREVIEW_CHAR_CAP = 120_000
const HOST_ROLLBACK_SNAPSHOT_CHAR_CAP = 8_000_000

function hostPatchPreview(before, after) {
  const left = String(before ?? '')
  const right = String(after ?? '')
  if (left.length <= HOST_PATCH_PREVIEW_CHAR_CAP && right.length <= HOST_PATCH_PREVIEW_CHAR_CAP) {
    return { before: left, after: right, beforeTruncated: false, afterTruncated: false }
  }

  let prefix = 0
  const commonLimit = Math.min(left.length, right.length)
  while (prefix < commonLimit && left.charCodeAt(prefix) === right.charCodeAt(prefix)) prefix += 1
  let suffix = 0
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left.charCodeAt(left.length - suffix - 1) === right.charCodeAt(right.length - suffix - 1)
  ) suffix += 1

  let start = Math.max(0, prefix - 2_000)
  const newline = left.lastIndexOf('\n', start)
  if (newline >= 0) start = newline + 1
  const leftEnd = Math.min(left.length, left.length - suffix + 2_000)
  const rightEnd = Math.min(right.length, right.length - suffix + 2_000)
  const beforeEnd = Math.min(leftEnd, start + HOST_PATCH_PREVIEW_CHAR_CAP)
  const afterEnd = Math.min(rightEnd, start + HOST_PATCH_PREVIEW_CHAR_CAP)
  const omittedBefore = start > 0 ? `…（前文省略，约 ${start} 字符）…\n` : ''
  const omittedAfter = (end, total) => end < total ? `\n…（后文省略，约 ${total - end} 字符）…` : ''
  return {
    before: omittedBefore + left.slice(start, beforeEnd) + omittedAfter(beforeEnd, left.length),
    after: omittedBefore + right.slice(start, afterEnd) + omittedAfter(afterEnd, right.length),
    beforeTruncated: start > 0 || beforeEnd < left.length,
    afterTruncated: start > 0 || afterEnd < right.length,
  }
}

function resolveSafeHostPath(root, rel) {
  return resolveSafeWorkspacePath(root, rel, { normalizeModelPaths: false })
}

function verificationFailureWorkspacePaths(output, root, limit = 3) {
  let text = String(output || '').replace(/file:\/\//g, '')
  try { text = decodeURIComponent(text) } catch { /* keep raw stack */ }
  const normalizedRoot = String(root || '').replace(/\\/g, '/').replace(/\/$/, '')
  if (!normalizedRoot) return []
  const found = []
  for (const line of text.replace(/\\/g, '/').split('\n')) {
    const marker = `${normalizedRoot}/`
    const index = line.indexOf(marker)
    if (index < 0) continue
    const tail = line.slice(index + marker.length)
    const match = tail.match(/^([^:\s)]+)/)
    const rel = String(match?.[1] || '').replace(/^[/\\]+/, '')
    if (!rel || rel.split(/[/\\]/).includes('..') || found.includes(rel)) continue
    const abs = resolveSafeHostPath(root, rel)
    if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue
    found.push(rel)
    if (found.length >= limit) break
  }
  return found
}

/**
 * 将“安装某依赖并在指定源码中使用”作为一个不可拆开的任务条件。
 * 仅有 package.json/package-lock 变化不代表任务完成，避免安装命令成功后过早收尾。
 */
export function dependencyTaskObligation({ userLine, root, toolTrace = [] }) {
  const line = String(userLine || '')
  const match = line.match(/(?:安装|install|add)\s+([@A-Za-z0-9][@A-Za-z0-9._/-]*)/i)
  const dependency = String(match?.[1] || '').trim()
  if (!dependency) return null

  const packagePath = path.join(root, 'package.json')
  let manifestHasDependency = false
  try {
    const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'))
    manifestHasDependency = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
      .some((field) => Object.prototype.hasOwnProperty.call(pkg?.[field] || {}, dependency))
  } catch {
    manifestHasDependency = false
  }
  const installCommandSucceeded = toolTrace.some((item) =>
    item?.tool === 'run_command' &&
    item?.ok !== false &&
    /(?:npm\s+(?:i|install)|pnpm\s+add|yarn\s+add|bun\s+add)\b/i.test(String(item?.detail || '')) &&
    String(item?.detail || '').includes(dependency),
  )
  if (!manifestHasDependency) {
    return {
      type: installCommandSucceeded ? 'dependency-manifest' : 'dependency-install',
      message: installCommandSucceeded
        ? `依赖安装命令已运行，但 package.json 尚未记录 ${dependency}。请用会更新清单的安装命令重新安装并确认成功。`
        : `用户要求安装 ${dependency}，但 package.json 尚未记录该依赖。立即用 run_command 执行 \`npm install ${dependency}\`。`,
      contextPaths: fs.existsSync(packagePath) ? ['package.json'] : [],
    }
  }

  const sourcePaths = [...new Set(line.match(
    /\b(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|rb|php)\b/gi,
  ) || [])]
    .map((rel) => rel.replace(/^\.\//, ''))
    .filter((rel) => {
      const abs = resolveSafeHostPath(root, rel)
      return Boolean(abs && fs.existsSync(abs) && fs.statSync(abs).isFile())
    })
  const missingUsage = sourcePaths.filter((rel) => {
    const abs = resolveSafeHostPath(root, rel)
    return !fs.readFileSync(abs, 'utf8').includes(dependency)
  })
  if (missingUsage.length) {
    return {
      type: 'dependency-use',
      message: `依赖 ${dependency} 已安装，但尚未在用户指定的 ${missingUsage.join('、')} 中导入并使用。请读取这些文件并完成源码修改。`,
      contextPaths: missingUsage,
    }
  }
  return null
}

/**
 * 自动修复仍未通过时，只恢复本轮由 Host 写入且未被外部再次改动的文件。
 * @param {{ root: string, rollbackSnapshots?: Map<string, any>, readSnapshots?: Map<string, string> }} ctx
 */
async function rollbackHostWrites(ctx) {
  const result = rollbackTextEdits({
    workspaceRoot: ctx.root,
    snapshots: ctx.mutation?.snapshots,
  })
  const { restored, failed } = result
  for (const rel of restored) {
    const snapshot = ctx.mutation?.snapshots.get(rel)
    if (snapshot?.isNewFile) ctx.readSnapshots?.delete(rel)
    else ctx.readSnapshots?.set(rel, contentFingerprint(snapshot?.before ?? ''))
  }
  if (restored.length) {
    try { await updateCodeIndexForFiles(restored) } catch { /* next search can rebuild */ }
    markGraphifyNeedsUpdate(restored)
  }
  return { restored, failed }
}

function persistTurnCheckpoint(ctx) {
  if (!(ctx.rollbackSnapshots instanceof Map) || ctx.rollbackSnapshots.size === 0) return null
  const finalized = finalizeTargetedWorkspaceCheckpoint({
    workspaceRoot: ctx.root,
    id: ctx.requestId || undefined,
    snapshots: ctx.rollbackSnapshots,
  })
  if (!finalized.ok || !finalized.changes.length) return null
  const saved = saveWorkspaceCheckpoint(ctx.checkpointDataDir || PROJECT_DATA_DIR, finalized)
  return saved?.saved ? saved.id : null
}

function loadResumableRollbackSnapshots({ requestId, root, dataDir, conflicts }) {
  const snapshots = new Map()
  if (!requestId) return snapshots
  try {
    const checkpoint = loadWorkspaceCheckpoint(dataDir || PROJECT_DATA_DIR, requestId)
    if (path.resolve(String(checkpoint?.workspaceRoot || '')) !== path.resolve(root)) return snapshots
    for (const change of checkpoint?.changes || []) {
      const rel = String(change?.path || '').replace(/\\/g, '/')
      const abs = rel ? resolveSafeHostPath(root, rel) : null
      if (!abs) {
        if (rel) conflicts.push(rel)
        continue
      }
      const currentFingerprint = fs.existsSync(abs)
        ? contentFingerprint(fs.readFileSync(abs))
        : null
      if (currentFingerprint !== (change?.afterFingerprint ?? null)) {
        conflicts.push(rel)
        continue
      }
      snapshots.set(rel, {
        before: change?.before?.content
          ? Buffer.from(change.before.content).toString('utf8')
          : '',
        isNewFile: !change?.before,
        originalMode: change?.before?.mode,
        lastWrittenFingerprint: change?.afterFingerprint ?? null,
      })
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  return snapshots
}

function upsertHostFilePatch(ctx, patch) {
  if (!Array.isArray(ctx.filePatches) || !patch?.path) return
  const index = ctx.filePatches.findIndex((item) => item?.path === patch.path)
  if (index >= 0) ctx.filePatches[index] = patch
  else ctx.filePatches.push(patch)
}

function freshReadMatchesDisk(ctx, rel, content) {
  const expected = ctx.readSnapshots?.get(rel)
  return Boolean(expected && expected === contentFingerprint(content))
}

async function cancelCurrentMutation(ctx, error) {
  const rollback = await rollbackHostWrites(ctx)
  const restored = new Set(rollback.restored)
  for (const rel of restored) {
    const previous = ctx.mutation.previous.get(rel)
    if (!previous.written) ctx.writtenPaths.delete(rel)
    if (previous.snapshot) ctx.rollbackSnapshots.set(rel, previous.snapshot)
    else ctx.rollbackSnapshots.delete(rel)
  }
  if (Array.isArray(ctx.filePatches)) {
    const kept = ctx.filePatches.filter((patch) => !restored.has(patch?.path))
    for (const rel of restored) {
      const previous = ctx.mutation.previous.get(rel).patch
      if (previous) kept.push(previous)
    }
    ctx.filePatches.splice(0, ctx.filePatches.length, ...kept)
  }
  return {
    ok: false,
    transactionRolledBack: rollback.failed.length === 0,
    rolledBackPaths: rollback.restored,
    rollbackFailures: rollback.failed,
    error: `${error}${rollback.failed.length ? '；部分文件未能安全恢复，请审阅工作区。' : ''}`,
  }
}

async function persistMutationCheckpoint(ctx) {
  try {
    ctx.checkpointId = persistTurnCheckpoint(ctx)
    return { ok: true, checkpointId: ctx.checkpointId }
  } catch (error) {
    return cancelCurrentMutation(ctx, `无法保存可撤销检查点：${error?.message || String(error)}`)
  }
}

function recordMutation(ctx, rel, snapshot) {
  const { snapshots, previous } = ctx.mutation
  if (!previous.has(rel)) {
    previous.set(rel, {
      written: ctx.writtenPaths.has(rel),
      snapshot: ctx.rollbackSnapshots.get(rel),
      patch: ctx.filePatches?.find((patch) => patch.path === rel),
    })
  }
  snapshots.set(rel, snapshot)
}

async function persistWrite(rel, content, ctx, expectedFingerprint = null) {
  const {
    root,
    mode,
    deferredWrites,
    writtenPaths,
    filePatches,
    readSnapshots,
    rollbackSnapshots,
  } = ctx
  if (mode === 'ask') {
    return { ok: false, error: 'Ask 模式禁止写盘；请切换 Agent/Plan' }
  }
  if (mode === 'plan' || mode === 'propose') {
    deferredWrites.push({ path: rel, content })
    writtenPaths.add(rel)
    return { ok: true, deferred: true, path: rel, note: 'Plan：已暂存待 Accept' }
  }
  try {
    fs.accessSync(root, fs.constants.R_OK | fs.constants.W_OK)
  } catch (error) {
    const code = String(error?.code || 'ACCESS_DENIED')
    return {
      ok: false,
      error: `工作区写入权限检查失败（${code}）：Bridge 进程无权写入当前工作区「${root}」。`,
    }
  }
  const abs = resolveSafeHostPath(root, rel)
  if (!abs) return { ok: false, error: 'path escape or symlink outside workspace' }
  let before = ''
  if (fs.existsSync(abs)) {
    try { before = fs.readFileSync(abs, 'utf8') }
    catch { return { ok: false, error: `无法读取「${rel}」的写前快照；为保证可撤销，本轮未覆盖该文件。` } }
  }
  const observedFingerprint = contentFingerprint(before)
  const expectedSnapshot = readSnapshots?.get(rel)
  if (
    (expectedFingerprint && expectedFingerprint !== observedFingerprint) ||
    (expectedSnapshot && expectedSnapshot !== observedFingerprint)
  ) {
    return {
      ok: false,
      conflict: true,
      error: `文件「${rel}」在读取后已被其他操作修改；为避免覆盖新内容，请重新读取并重新应用修改。`,
    }
  }
  const saved = applyTextEdit({
    workspaceRoot: root,
    path: rel,
    content,
    expectedFingerprint: observedFingerprint,
    snapshotCharCap: HOST_ROLLBACK_SNAPSHOT_CHAR_CAP,
    normalizeModelPaths: false,
  })
  if (!saved.ok) return saved
  const { isNewFile, originalMode } = saved
  if (rollbackSnapshots instanceof Map) {
    const existingSnapshot = rollbackSnapshots.get(rel)
    recordMutation(ctx, rel, { before, isNewFile, originalMode, lastWrittenFingerprint: contentFingerprint(content) })
    rollbackSnapshots.set(rel, {
      before: existingSnapshot?.before ?? before,
      isNewFile: existingSnapshot?.isNewFile ?? isNewFile,
      originalMode: existingSnapshot?.originalMode ?? originalMode,
      lastWrittenFingerprint: contentFingerprint(content),
    })
  }
  writtenPaths.add(rel)
  ctx.writeRevision = Number(ctx.writeRevision || 0) + 1
  ctx.ranVerify = false
  ctx.verificationPassed = false
  ctx.lastVerificationOutput = ''
  readSnapshots?.set(rel, contentFingerprint(content))
  if (Array.isArray(filePatches)) {
    const existing = filePatches.find((p) => p && p.path === rel)
    const preview = hostPatchPreview(before, content)
    upsertHostFilePatch(ctx, {
      path: rel,
      ...preview,
      checkpointBefore: existing?.checkpointBefore ?? (isNewFile ? '' : before),
      isNewFile,
      operation: isNewFile ? 'create' : 'edit',
      undoPaths: [rel],
    })
  }
  let indexUpdate = null
  try {
    indexUpdate = await updateCodeIndexForFiles([rel])
  } catch (e) {
    indexUpdate = { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  const graphUpdate = markGraphifyNeedsUpdate([rel])
  return {
    ok: true,
    written: true,
    path: rel,
    ...hostPatchPreview(before, content),
    isNewFile,
    indexUpdate,
    graphUpdate,
    hint: '写盘后请 run_tests 或 run_command 验证',
  }
}

const activeWorkspaceWrites = new Map()

export async function runTool(name, args, ctx) {
  if (!isHostMutationTool(name) || ctx.mode !== 'agent') return runToolOperation(name, args, ctx)
  const root = ctx.root
  const previous = activeWorkspaceWrites.get(root)
  let release
  const finished = new Promise((resolve) => { release = resolve })
  activeWorkspaceWrites.set(root, finished)
  if (previous) await previous
  ctx.mutation = { snapshots: new Map(), previous: new Map() }
  try {
    if (ctx.requestSignal?.aborted) return { ok: false, error: '任务已停止' }
    return await runToolOperation(name, args, ctx)
  } catch (error) {
    return cancelCurrentMutation(ctx, error?.message || String(error))
  } finally {
    if (activeWorkspaceWrites.get(root) === finished) activeWorkspaceWrites.delete(root)
    release()
  }
}

async function runToolOperation(name, args, ctx) {
  const { root, mode, writtenPaths, readPaths, filePatches, confirmedAppliedPaths } = ctx
  const diagnosticPaths = new Set([
    ...writtenPaths,
    ...(confirmedAppliedPaths instanceof Set ? confirmedAppliedPaths : []),
  ])
  if (ctx.mcpRuntime?.routes?.has(name)) {
    return ctx.mcpRuntime.call(name, args, ctx.requestSignal, ctx.beforeMcpDispatch)
  }
  if (name === 'code_search') {
    const q = String(args?.query || '').trim()
    if (!q) return { ok: false, error: 'empty query' }
    if (path.resolve(loadWorkspace() || '.') !== root) {
      return { ok: false, errorCode: 'workspace-changed', error: '任务工作区已切换，请切回原工作区。' }
    }
    const options = { query: q, expectedWorkspace: root }
    // 三条检索都必须真正异步：同步 execFileSync / 大 JSON 解析会阻塞 Bridge 事件循环，
    // 让 /health 超时并触发看门狗误判。
    const settled = await Promise.allSettled([
      searchCodeIndex({ ...options, maxResults: 12 }),
      workspaceRipgrep({ ...options, maxResults: 16 }),
      workspaceGraphifyQuery({ ...options, budget: 1200 }),
    ])
    const [sem, rg, graph] = settled.map((entry) => entry.status === 'fulfilled'
      ? entry.value
      : { ok: false, error: entry.reason?.message || String(entry.reason) })
    if (path.resolve(loadWorkspace() || '.') !== root) {
      return { ok: false, errorCode: 'workspace-changed', error: '搜索期间工作区已切换，本次结果已弃用。' }
    }
    const target = q.replace(/\\/g, '/').replace(/^\.\//, '')
    const files = [...new Set([
      ...(isExistingHostFile(root, target) ? [target] : []),
      ...(/^[^\s*?]+\.[\p{L}\p{N}_-]+$/u.test(target) ? findWorkspaceFilesByBasename(root, target) : []),
    ])]
    if (!files.length && !sem.ok && !rg.ok && (!graph.ok || graph.needsUpdate)) {
      return { ok: false, errorCode: 'search-unavailable',
        error: `当前检索不可用。内容搜索：${rg.error || '不可用'}。代码索引：${sem.error || '不可用'}。` }
    }
    const graphFiles = (graph.files || []).filter((rel) => isExistingHostFile(root, rel))
    const result = {
      ok: true,
      files,
      semantic: (sem.hits || []).filter((hit) => isExistingHostFile(root, hit.relPath)).slice(0, 8),
      ripgrep: (rg.hits || []).filter((hit) => isExistingHostFile(root, hit.relPath)).slice(0, 10),
      ...(!rg.ok ? { ripgrepError: rg.error || '内容检索失败' } : {}),
      ...(!sem.ok ? { semanticError: sem.error || '代码索引不可用' } : {}),
      graph: graph.ok && !graph.needsUpdate
        ? {
            files: graphFiles.slice(0, 12),
            ...(graphFiles.length && graphFiles.length === graph.files.length
              ? { preview: (graph.markdown || '').slice(0, 1200) } : {}),
          }
        : { error: graph.needsUpdate ? '结构索引待更新' : graph.error || '结构索引失败' },
    }
    // 记住精确标识符检索的全部落点，用于写入事务收尾前检查跨文件重命名是否遗漏。
    const resultPaths = codeSearchResultPaths(result)
    if (/^[A-Za-z_$][\w$]*$/.test(q) && ctx.identifierSearches instanceof Map) {
      const paths = resultPaths
      if (paths.length) ctx.identifierSearches.set(q, paths)
    }
    if (ctx.codeSearches instanceof Map) {
      ctx.codeSearches.set(q, resultPaths)
    }
    if (ctx.codeSearchResults instanceof Map) ctx.codeSearchResults.set(q, result)
    if (ctx.codeSearchCounts instanceof Map) {
      ctx.codeSearchCounts.set(q, (ctx.codeSearchCounts.get(q) || 0) + 1)
    }
    return result
  }
  if (name === 'read_file') {
    const requested = String(args?.path || '').replace(/\\/g, '/')
    if (!requested || requested.split(/[/\\]/).includes('..')) return { ok: false, error: 'invalid path' }
    const abs = resolveSafeHostPath(root, requested)
    if (!abs) return { ok: false, error: 'path escape or symlink outside workspace' }
    const rel = path.isAbsolute(requested)
      ? path.relative(fs.realpathSync(root), abs).replace(/\\/g, '/') || '.'
      : path.posix.normalize(requested)
    let text
    try {
      if (!fs.statSync(abs).isFile()) {
        return { ok: false, path: rel, errorCode: 'not-a-file', error: `路径「${rel}」不是普通文件。目录请用 list_dir。` }
      }
      text = fs.readFileSync(abs, 'utf8')
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error?.code)) {
        return { ok: false, path: rel, errorCode: 'file-read-failed', error: `无法读取「${rel}」（${error?.code || '读取失败'}）。` }
      }
      const related = confirmedReadAlternatives(root, rel, [
        ...readPaths, ...(ctx.rollbackSnapshots?.keys() || []),
      ])
      const base = path.posix.basename(rel)
      return {
        ok: false,
        errorCode: 'file-not-found',
        path: rel,
        suggestedPaths: related,
        error: [
          `文件不存在：${rel}。`,
          related.length ? `工作区内同名文件：${related.join('、')}。请按实际导入关系确认目标。` : '',
          !related.length && base
            ? `请用 code_search 或 glob（如 **/${base}）定位真实路径，禁止反复读取已确认不存在的路径。`
            : '',
        ].filter(Boolean).join(''),
      }
    }
    const readBudget = Math.min(40_000, Math.max(2_000, Number(ctx.readMaxChars) || 16_000))
    const requestedMax = Number(args?.maxChars)
    const maxChars = Math.min(
      readBudget,
      Math.max(2_000, Number.isFinite(requestedMax) && requestedMax > 0 ? requestedMax : readBudget),
    )
    const offset = Math.max(0, Math.floor(Number(args?.offset) || 0))
    const limit = Math.min(1000, Math.max(1, Math.floor(Number(args?.limit) || 200)))
    ctx.readSnapshots?.set(rel, contentFingerprint(text))
    const allLines = text.split(/\r?\n/)
    const page = []
    let chars = 0
    let nextOffset = offset
    let lineTruncated = false
    for (; nextOffset < allLines.length && page.length < limit; nextOffset += 1) {
      const rendered = `${String(nextOffset + 1).padStart(5, ' ')} │ ${allLines[nextOffset]}`
      if (!page.length && rendered.length > maxChars) {
        page.push(rendered.slice(0, maxChars))
        lineTruncated = true
        nextOffset += 1
        break
      }
      if (page.length && chars + rendered.length + 1 > maxChars) break
      page.push(rendered)
      chars += rendered.length + 1
    }
    readPaths.add(rel)
    ctx.readCoverage?.set(rel, {
      full: offset === 0 && !lineTruncated && nextOffset >= allLines.length,
      truncated: lineTruncated || nextOffset < allLines.length,
      offset,
      nextOffset: nextOffset < allLines.length ? nextOffset : null,
      lineCount: allLines.length,
    })
    if (ctx.readWindows instanceof Map && page.length) {
      const windows = ctx.readWindows.get(rel) || []
      windows.push([offset + 1, offset + page.length])
      ctx.readWindows.set(rel, windows.slice(-20))
    }
    const atEnd = nextOffset >= allLines.length
    const lastReturned = offset + page.length
    return {
      ok: true,
      path: rel,
      offset,
      lineCount: allLines.length,
      lineTruncated,
      nextOffset: atEnd ? null : nextOffset,
      truncated: lineTruncated || !atEnd,
      content: page.join('\n'),
      // 本地模型常把“还需要看某段”写在正文里却不发起调用；给出可直接复制的参数，
      // Host 也会在下一轮按模型自述的区间代为读取。
      ...(!atEnd
        ? {
            nextReadArgs: { path: rel, offset: nextOffset, limit },
            hint: `本次返回第 ${offset + 1}-${lastReturned} 行（共 ${allLines.length} 行）。继续阅读请立即调用 read_file 并传入 ${JSON.stringify({ path: rel, offset: nextOffset, limit })}；不要只在正文说明“需要再读”。`,
          }
        : offset > 0
          ? {
              hint: `已返回至文件末尾（第 ${offset + 1}-${lastReturned} 行，共 ${allLines.length} 行）。如需更早内容，调用 read_file 并设置更小的 offset（例如 offset=0）。`,
            }
          : { hint: `已完整返回文件（共 ${allLines.length} 行），可直接基于该内容编辑或验证。` }),
    }
  }
  if (name === 'list_dir') {
    const rel = String(args?.path || '.').replace(/^[/\\]+/, '').replace(/\\/g, '/') || '.'
    if (rel.split(/[/\\]/).includes('..')) return { ok: false, error: 'invalid path' }
    const abs = resolveSafeHostPath(root, rel)
    if (!abs) return { ok: false, error: 'path escape or symlink outside workspace' }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      return { ok: false, error: 'directory not found' }
    }
    const limit = Math.min(1000, Math.max(1, Math.floor(Number(args?.limit) || 200)))
    const all = fs.readdirSync(abs, { withFileTypes: true })
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    const entries = all.slice(0, limit).map((entry) => ({
      name: entry.name,
      type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
    }))
    return { ok: true, path: rel, entries, truncated: all.length > entries.length }
  }
  if (name === 'glob') {
    const pattern = String(args?.pattern || '').trim().replace(/\\/g, '/')
    const rel = String(args?.path || '.').replace(/^[/\\]+/, '').replace(/\\/g, '/') || '.'
    if (!pattern || pattern.split(/[/\\]/).includes('..') || rel.split(/[/\\]/).includes('..')) return { ok: false, error: 'invalid glob' }
    const abs = resolveSafeHostPath(root, rel)
    if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      return { ok: false, error: 'start directory not found or unsafe' }
    }
    const matcher = globPatternToRegExp(pattern)
    const limit = Math.min(1000, Math.max(1, Math.floor(Number(args?.limit) || 200)))
    const matches = []
    const rootForRelative = fs.realpathSync(root)
    const excluded = new Set([
      '.git', 'node_modules', '.claudecode', 'dist', 'build', 'coverage', 'dist-electron',
      '.venv', 'venv', 'site-packages', '__pycache__', '.mypy_cache', '.pytest_cache',
      '.ruff_cache', '.tox', 'graphify-out',
    ])
    // 大型工作区（含 venv/模型/构建产物）里同步递归 readdir 会阻塞 Bridge 事件循环，
    // 这里改用异步读取，并对已访问条目设上限，保证工具返回时间可控。
    const MAX_VISITED = 80_000
    let visited = 0
    const walk = async (dir) => {
      if (matches.length >= limit || visited >= MAX_VISITED) return
      let entries
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (matches.length >= limit || visited >= MAX_VISITED) return
        visited += 1
        if (entry.isDirectory() && excluded.has(entry.name)) continue
        if (entry.isSymbolicLink()) continue
        const child = path.join(dir, entry.name)
        if (entry.isDirectory()) await walk(child)
        else if (entry.isFile()) {
          const workspaceRel = path.relative(rootForRelative, child).replace(/\\/g, '/')
          const startRel = path.relative(abs, child).replace(/\\/g, '/')
          if (matcher.test(workspaceRel) || matcher.test(startRel)) matches.push(workspaceRel)
        }
      }
    }
    await walk(abs)
    return {
      ok: true,
      pattern,
      matches,
      truncated: matches.length >= limit || visited >= MAX_VISITED,
    }
  }
  if (name === 'search_replace') {
    const rel = String(args?.path || '').replace(/^[/\\]+/, '').replace(/\\/g, '/')
    if (!rel || rel.split(/[/\\]/).includes('..')) return { ok: false, error: 'invalid path' }
    const abs = resolveSafeHostPath(root, rel)
    if (!abs) return { ok: false, error: 'path escape or symlink outside workspace' }
    if (!fs.existsSync(abs)) return { ok: false, error: 'not found; use write_file to create' }
    const before = fs.readFileSync(abs, 'utf8')
    const oldString = String(args?.old_string ?? args?.oldString ?? '')
    const newString = String(args?.new_string ?? args?.newString ?? '')
    const exactIdentifierRename =
      !args?.replaceAll &&
      /^[A-Za-z_$][\w$]*$/.test(oldString) &&
      /^[A-Za-z_$][\w$]*$/.test(newString) &&
      ctx.identifierSearches instanceof Map &&
      ctx.identifierSearches.has(oldString)
    const applied = applySearchReplace(
      before,
      oldString,
      newString,
      Boolean(args?.replaceAll) || exactIdentifierRename,
    )
    if (!applied.ok) return applied
    if (applied.already_applied) {
      const after = fs.readFileSync(abs, 'utf8')
      if (contentFingerprint(after) !== contentFingerprint(before)) {
        return {
          ok: false,
          error: 'file changed concurrently; re-read before retrying already_applied check',
        }
      }
      confirmedAppliedPaths?.add(rel)
      ctx.ranVerify = false
      ctx.verificationPassed = false
      return {
        ok: true,
        already_applied: true,
        path: rel,
        replacements: 0,
        strategy: 'already_applied',
        via: 'search_replace',
        bytes: Buffer.byteLength(before, 'utf8'),
      }
    }
    const saved = await persistWrite(rel, applied.content, ctx, contentFingerprint(before))
    if (!saved.ok) return saved
    const checkpoint = await persistMutationCheckpoint(ctx)
    if (!checkpoint.ok) return checkpoint
    return {
      ...saved,
      checkpointId: checkpoint.checkpointId,
      replacements: applied.replacements,
      strategy: exactIdentifierRename && applied.replacements > 1
        ? 'identifier-rename-all'
        : applied.strategy,
      via: 'search_replace',
    }
  }
  if (name === 'write_file') {
    const rel = String(args?.path || '').replace(/^[/\\]+/, '').replace(/\\/g, '/')
    const content = String(args?.content ?? '')
    if (!rel || rel.split(/[/\\]/).includes('..')) return { ok: false, error: 'invalid path' }
    const abs = resolveSafeHostPath(root, rel)
    if (!abs) return { ok: false, error: 'path escape or symlink outside workspace' }
    if (fs.existsSync(abs)) {
      const before = fs.readFileSync(abs, 'utf8')
      const coverage = ctx.readCoverage?.get(rel)
      const largeExistingFile =
        before.length > Math.max(4_000, Number(ctx.readMaxChars) || 16_000) ||
        before.split(/\r?\n/).length > 1_000
      if (largeExistingFile || coverage?.truncated) {
        return {
          ok: false,
          preserveExisting: true,
          error: `文件「${rel}」未被完整读取或体积较大，禁止用 write_file 整体覆盖，以免丢失未读内容。请使用 search_replace 或 apply_patch 做局部修改。`,
        }
      }
      if (!coverage?.full || !freshReadMatchesDisk(ctx, rel, before)) {
        return {
          ok: false,
          preserveExisting: true,
          error: `文件「${rel}」尚未完整读取或读取后已变化；请先用 read_file 完整读取，再整体覆盖。`,
        }
      }
    }
    const saved = await persistWrite(rel, content, ctx)
    if (!saved.ok) return saved
    const checkpoint = await persistMutationCheckpoint(ctx)
    return checkpoint.ok ? { ...saved, checkpointId: checkpoint.checkpointId } : checkpoint
  }
  if (name === 'apply_patch') {
    const rel = String(args?.path || '').replace(/^[/\\]+/, '').replace(/\\/g, '/')
    if (!rel || rel.split(/[/\\]/).includes('..')) return { ok: false, error: 'invalid path' }
    const abs = resolveSafeHostPath(root, rel)
    if (!abs || !fs.existsSync(abs)) return { ok: false, error: 'not found' }
    const before = fs.readFileSync(abs, 'utf8')
    const patched = applyUnifiedPatch(before, args?.patch)
    if (!patched.ok) return patched
    const saved = await persistWrite(rel, patched.content, ctx, contentFingerprint(before))
    if (!saved.ok) return saved
    const checkpoint = await persistMutationCheckpoint(ctx)
    return checkpoint.ok
      ? { ...saved, hunks: patched.hunks, via: 'apply_patch', checkpointId: checkpoint.checkpointId }
      : checkpoint
  }
  if (name === 'multi_edit') {
    const edits = Array.isArray(args?.edits) ? args.edits.slice(0, 40) : []
    if (!edits.length) return { ok: false, error: 'edits must be a non-empty array' }
    const staged = new Map()
    for (const edit of edits) {
      const rel = String(edit?.path || '').replace(/^[/\\]+/, '').replace(/\\/g, '/')
      if (!rel || rel.split(/[/\\]/).includes('..')) return { ok: false, error: `invalid path: ${rel || '(empty)'}` }
      const abs = resolveSafeHostPath(root, rel)
      if (!abs || !fs.existsSync(abs)) return { ok: false, error: `not found: ${rel}` }
      let current = staged.has(rel) ? staged.get(rel) : fs.readFileSync(abs, 'utf8')
      const oldString = String(edit?.old_string ?? edit?.oldString ?? '')
      const newString = String(edit?.new_string ?? edit?.newString ?? '')
      const exactIdentifierRename =
        !edit?.replaceAll &&
        /^[A-Za-z_$][\w$]*$/.test(oldString) &&
        /^[A-Za-z_$][\w$]*$/.test(newString) &&
        ctx.identifierSearches instanceof Map &&
        ctx.identifierSearches.has(oldString)
      const applied = applySearchReplace(
        current,
        oldString,
        newString,
        Boolean(edit?.replaceAll) || exactIdentifierRename,
      )
      if (!applied.ok) return { ...applied, path: rel }
      staged.set(rel, applied.content)
    }
    if (mode === 'ask') return { ok: false, error: 'Ask 模式禁止修改文件' }
    const changedStaged = new Map()
    const alreadyAppliedPaths = []
    for (const [rel, content] of staged) {
      const abs = resolveSafeHostPath(root, rel)
      const before = fs.readFileSync(abs, 'utf8')
      if (contentFingerprint(content) === contentFingerprint(before)) {
        confirmedAppliedPaths?.add(rel)
        alreadyAppliedPaths.push(rel)
      } else {
        changedStaged.set(rel, content)
        confirmedAppliedPaths?.delete(rel)
      }
    }
    if (alreadyAppliedPaths.length) {
      ctx.ranVerify = false
      ctx.verificationPassed = false
    }
    if (mode === 'plan' || mode === 'propose') {
      for (const [rel, content] of changedStaged) await persistWrite(rel, content, ctx)
      return {
        ok: true,
        deferred: changedStaged.size > 0,
        pending: [...changedStaged.keys()],
        already_applied: alreadyAppliedPaths,
        edits: edits.length,
        via: 'multi_edit',
      }
    }
    const savedPaths = []
    for (const [rel, content] of changedStaged) {
      const before = fs.readFileSync(resolveSafeHostPath(root, rel), 'utf8')
      const saved = await persistWrite(rel, content, ctx, contentFingerprint(before))
      if (!saved.ok) return { ...saved, ...await cancelCurrentMutation(ctx, saved.error) }
      savedPaths.push(rel)
    }
    const checkpoint = await persistMutationCheckpoint(ctx)
    return checkpoint.ok
      ? {
          ok: true,
          written: savedPaths,
          already_applied: alreadyAppliedPaths,
          edits: edits.length,
          via: 'multi_edit',
          checkpointId: checkpoint.checkpointId,
        }
      : checkpoint
  }
  if (name === 'move_file' || name === 'delete_file') {
    if (mode === 'ask') return { ok: false, error: 'Ask 模式禁止修改文件' }
    if (mode === 'plan' || mode === 'propose') {
      return { ok: false, error: `Plan 只能审阅文本改动。请切换到 Agent 模式，或在资源管理器手动确认${name === 'delete_file' ? '删除' : '移动'}。` }
    }
    if (name === 'delete_file') {
      const rel = String(args?.path || '').replace(/^[/\\]+/, '').replace(/\\/g, '/')
      const abs = rel && !rel.split(/[/\\]/).includes('..') ? resolveSafeHostPath(root, rel) : null
      if (!abs || !fs.existsSync(abs)) return { ok: false, error: 'file not found or unsafe path' }
      if (!fs.statSync(abs).isFile()) return { ok: false, error: 'delete_file refuses directories' }
      const before = fs.readFileSync(abs, 'utf8')
      if (before.length > HOST_ROLLBACK_SNAPSHOT_CHAR_CAP) {
        return { ok: false, preserveExisting: true, error: `文件「${rel}」超过可撤销上限，已拒绝删除。` }
      }
      if (!freshReadMatchesDisk(ctx, rel, before)) {
        return { ok: false, preserveExisting: true, error: `删除前必须先用 read_file 读取并确认「${rel}」。` }
      }
      const stat = fs.statSync(abs)
      try { fs.rmSync(abs) }
      catch (error) { return { ok: false, error: `delete failed: ${error?.message || String(error)}` } }
      recordMutation(ctx, rel, { before, isNewFile: false, originalMode: stat.mode & 0o777, lastWrittenFingerprint: null })
      const existingDeleteSnapshot = ctx.rollbackSnapshots.get(rel)
      ctx.rollbackSnapshots.set(rel, existingDeleteSnapshot
        ? { ...existingDeleteSnapshot, lastWrittenFingerprint: null }
        : {
          before,
          isNewFile: false,
          originalMode: stat.mode & 0o777,
          lastWrittenFingerprint: null,
        })
      writtenPaths.add(rel)
      ctx.readSnapshots.delete(rel)
      upsertHostFilePatch(ctx, {
        path: rel,
        ...hostPatchPreview(before, ''),
        isNewFile: false,
        operation: 'delete',
        undoPaths: [rel],
      })
    } else {
      const from = String(args?.from || '').replace(/^[/\\]+/, '').replace(/\\/g, '/')
      const to = String(args?.to || '').replace(/^[/\\]+/, '').replace(/\\/g, '/')
      const fromAbs = from && !from.split(/[/\\]/).includes('..') ? resolveSafeHostPath(root, from) : null
      const toAbs = to && !to.split(/[/\\]/).includes('..') ? resolveSafeHostPath(root, to) : null
      if (!fromAbs || !toAbs || !fs.existsSync(fromAbs)) return { ok: false, error: 'source not found or unsafe path' }
      if (!fs.statSync(fromAbs).isFile()) return { ok: false, error: 'move_file refuses directories' }
      if (fs.existsSync(toAbs)) return { ok: false, error: 'destination already exists' }
      const before = fs.readFileSync(fromAbs, 'utf8')
      if (before.length > HOST_ROLLBACK_SNAPSHOT_CHAR_CAP) {
        return { ok: false, preserveExisting: true, error: `文件「${from}」超过可撤销上限，已拒绝移动。` }
      }
      if (!freshReadMatchesDisk(ctx, from, before)) {
        return { ok: false, preserveExisting: true, error: `移动前必须先用 read_file 读取并确认「${from}」。` }
      }
      const stat = fs.statSync(fromAbs)
      try {
        fs.mkdirSync(path.dirname(toAbs), { recursive: true })
        fs.renameSync(fromAbs, toAbs)
      } catch (error) {
        return { ok: false, error: `move failed: ${error?.message || String(error)}` }
      }
      recordMutation(ctx, from, { before, isNewFile: false, originalMode: stat.mode & 0o777, lastWrittenFingerprint: null })
      recordMutation(ctx, to, { before: '', isNewFile: true, lastWrittenFingerprint: contentFingerprint(before) })
      const existingFromSnapshot = ctx.rollbackSnapshots.get(from)
      ctx.rollbackSnapshots.set(from, existingFromSnapshot
        ? { ...existingFromSnapshot, lastWrittenFingerprint: null }
        : {
          before,
          isNewFile: false,
          originalMode: stat.mode & 0o777,
          lastWrittenFingerprint: null,
        })
      const existingToSnapshot = ctx.rollbackSnapshots.get(to)
      ctx.rollbackSnapshots.set(to, {
        ...(existingToSnapshot || { before: '', isNewFile: true, originalMode: stat.mode & 0o777 }),
        lastWrittenFingerprint: contentFingerprint(before),
      })
      writtenPaths.add(from)
      writtenPaths.add(to)
      ctx.readSnapshots.delete(from)
      ctx.readSnapshots.set(to, contentFingerprint(before))
      const undoPaths = [from, to]
      upsertHostFilePatch(ctx, {
        path: from,
        ...hostPatchPreview(before, ''),
        isNewFile: false,
        operation: 'move',
        undoPaths,
      })
      upsertHostFilePatch(ctx, {
        path: to,
        ...hostPatchPreview('', before),
        isNewFile: true,
        operation: 'move',
        undoPaths,
      })
    }
    ctx.writeRevision = Number(ctx.writeRevision || 0) + 1
    ctx.ranVerify = false
    ctx.verificationPassed = false
    const changedPaths = name === 'delete_file'
      ? [String(args.path).replace(/\\/g, '/')]
      : [String(args.from).replace(/\\/g, '/'), String(args.to).replace(/\\/g, '/')]
    try { await updateCodeIndexForFiles(changedPaths) } catch { /* next search rebuilds */ }
    markGraphifyNeedsUpdate(changedPaths)
    const checkpoint = await persistMutationCheckpoint(ctx)
    if (!checkpoint.ok) return checkpoint
    return {
      ok: true,
      written: true,
      paths: name === 'delete_file'
        ? [String(args.path).replace(/\\/g, '/')]
        : [String(args.from).replace(/\\/g, '/'), String(args.to).replace(/\\/g, '/')],
      via: name,
      checkpointId: checkpoint.checkpointId,
    }
  }
  if (name === 'propose_plan') {
    if (mode === 'agent' || !ctx.requestId) return { ok: false, error: '当前执行不接受新方案。' }
    const objective = String(args?.objective || '').trim()
    const rawSteps = Array.isArray(args?.steps) ? args.steps : []
    const steps = rawSteps.map(({ id, title, acceptance, evidencePaths }) => ({
      id: String(id || '').trim(),
      title: String(title || '').trim(),
      acceptance: String(acceptance || '').trim(),
      evidencePaths: [...new Set((evidencePaths || []).map((rel) =>
        path.posix.normalize(String(rel).replace(/\\/g, '/'))))],
    }))
    const readPaths = new Set([...ctx.readPaths].map((rel) => path.posix.normalize(rel)))
    const valid = objective && objective.length <= 600 && steps.length && steps.length <= 20 &&
      new Set(steps.map(({ id }) => id)).size === steps.length &&
      steps.every(({ id, title, acceptance, evidencePaths }) =>
        id && id.length <= 100 && title && title.length <= 300 && acceptance && acceptance.length <= 500 &&
        evidencePaths.length <= 10 && evidencePaths.every((rel) => readPaths.has(rel))) &&
      steps.some(({ evidencePaths }) => evidencePaths.length)
    if (!valid) return { ok: false, error: '方案需包含目标、唯一的步骤编号、具体验收条件及至少一个已读取的证据文件。' }
    ctx.proposal = { id: ctx.requestId, objective, steps }
    return { ok: true, proposal: ctx.proposal }
  }
  if (name === 'todo_write') {
    const prior = new Map((ctx.todos || []).map((item) => [item.id, item]))
    if (!Array.isArray(args?.items) || !args.items.length || args.items.length > 50) {
      return { ok: false, error: '请提供 1 到 50 个待办更新。' }
    }
    const items = args.items.map((item) => ({
      ...item,
      title: item?.title ?? prior.get(String(item?.id || '').trim())?.title,
    }))
    const updates = normalizeTodoPlan(items)
    if (!updates.ok) return { ...updates, items: ctx.todos }
    for (const item of updates.items) {
      const existing = prior.get(item.id)
      if ((!existing && ctx.boundPlan) || (existing && (
        item.title !== existing.title || (existing.status === 'completed' && item.status !== 'completed')
      ))) {
        return { ok: false, items: ctx.todos, error: `不能替换原步骤「${item.id}」的标题、重置已完成步骤，或改变已确认方案的范围。` }
      }
      prior.set(item.id, item)
    }
    if (prior.size > 50) return { ok: false, items: ctx.todos, error: '待办总数不得超过 50 项。' }
    const normalized = normalizeTodoPlan([...prior.values()])
    if (!normalized.ok) return { ...normalized, items: ctx.todos }
    ctx.todos = normalized.items
    ctx.taskProgress?.noteTodoWrite({ todos: ctx.todos, verification: ctx.verification })
    return {
      ok: true,
      items: ctx.todos,
      completed: ctx.todos.filter((item) => item.status === 'completed').length,
      total: ctx.todos.length,
      taskProgress: ctx.taskProgress?.summary(ctx.todos),
    }
  }
  if ((name === 'run_command' || name === 'run_tests') && mode !== 'agent') {
    return { ok: false, error: '当前模式未授权执行工作区命令。' }
  }
  if (name === 'run_command') {
    const cmd = String(args?.command || '')
    const verifies = isVerificationCommand(cmd, ctx.userLine)
    if (isShellSearchThatShouldUseCodeSearch(cmd, ctx)) {
      return {
        ok: false,
        error: '探索阶段禁止 grep/rg/find；请用 code_search + read_file（写盘后的核对 grep 可用）',
        redirect: 'code_search',
      }
    }
    const r = await workspaceRunCommand({
      command: args?.command,
      expectedWorkspace: root,
      preferProjectTestEnvironment: !String(ctx.userLine || '').includes(cmd),
      recordVerificationLog: verifies,
      cwd: args?.cwd,
      timeoutMs: args?.timeoutMs,
      mode,
      runId: ctx.requestId || undefined,
    })
    if (verifies) {
      recordVerification(ctx, 'run_command', r)
      if (ctx.verificationPassed || r?.errorCode === 'verification-unavailable') ctx.lastFailedVerificationCommand = null
      else {
        ctx.lastFailedVerificationCommand = {
          command: cmd,
          cwd: args?.cwd == null ? undefined : String(args.cwd),
        }
      }
    }
    if (r?.errorCode === 'verification-unavailable') return r
    let outcome = r
    if (r && r.ok === false && diagnosticPaths.size) {
      const diag = await collectDiagnostics([], diagnosticPaths)
      outcome = { ...r, diagnostics: diag.problems }
    }
    const hint = commandFailureHint(cmd, outcome)
    return hint ? { ...outcome, hint } : outcome
  }
  if (name === 'run_tests') {
    const r = await workspaceRunTests({
      extraArgs: args?.extraArgs,
      affectedPaths: [...(ctx.rollbackSnapshots?.keys() || ctx.writtenPaths || [])],
      expectedWorkspace: root,
      timeoutMs: args?.timeoutMs,
      mode,
      runId: ctx.requestId || undefined,
    })
    recordVerification(ctx, 'run_tests', r)
    if (ctx.verificationPassed || r?.errorCode === 'verification-unavailable') ctx.lastFailedVerificationCommand = null
    if (r?.errorCode === 'verification-unavailable') return r
    if (r && r.ok === false) {
      const diag = await collectDiagnostics([], diagnosticPaths)
      return {
        ...r,
        diagnostics: diag.problems,
        diagnosticsNote:
          diag.problems?.length
            ? '测试失败；已附带近期写盘文件的 lint/LSP 诊断，请据此修复'
            : '测试失败；无额外诊断，请根据 output 修复',
      }
    }
    return r
  }
  if (name === 'run_project') {
    if (mode !== 'agent') return { ok: false, error: '当前模式未授权启动项目。' }
    // 同一工作区已经在跑：直接复用现有实例，不重启、不换端口。
    const current = projectPreview.getProjectPreviewStatus()
    if (current.running && current.cwd && path.resolve(current.cwd) === path.resolve(root)) {
      return {
        ok: true,
        reused: true,
        url: current.url,
        kind: current.kind,
        label: current.label,
        entryRel: current.entryRel,
        port: current.port,
        note: current.url
          ? '项目已在运行，已返回现有可打开地址。'
          : '项目已在运行，但当前没有可打开的页面；端口不代表页面。',
      }
    }
    const started = await projectPreview.startProjectPreview(root, {
      hint: String(ctx.userLine || '').slice(0, 300),
    })
    if (!started?.ok) {
      return {
        ok: false,
        error: String(started?.error || '未能检测到可启动的项目入口或命令。'),
      }
    }
    return {
      ok: true,
      url: started.url || null,
      baseUrl: started.baseUrl || null,
      listening: started.listening === true,
      kind: started.kind || null,
      label: started.label || null,
      entryRel: started.entryRel || null,
      command: started.command || null,
      reusedPort: started.reusedPort || null,
      note: started.url
        ? '预览已启动；在答复中给出这个地址即可。'
        : '进程已启动但没有可打开的页面；只能报告监听地址，不得把接口地址当页面。',
    }
  }
  if (name === 'get_diagnostics') {
    return collectDiagnostics(args?.paths, diagnosticPaths)
  }
  if (name === 'git_status') {
    const status = await workspaceRunCommand({
      command: 'git status --short && git diff --stat && git diff --cached --stat',
      mode: 'ask',
      expectedWorkspace: root,
      timeoutMs: 30_000,
    })
    return {
      ok: status.ok !== false,
      status: String(status.output || '').slice(0, 8000),
      error: status.error || (status.ok === false ? String(status.output || '').trim().slice(0, 8000) : undefined),
      exitCode: status.exitCode,
    }
  }
  return { ok: false, error: `unknown tool ${name}` }
}

function recordVerification(ctx, tool, result) {
  const ran = typeof result?.exitCode === 'number'
  const status = result?.errorCode === 'verification-unavailable' ? 'unavailable' : ran
    ? result.ok === true && result.exitCode === 0 ? 'passed' : 'failed'
    : 'unavailable'
  ctx.ranVerify = true
  ctx.verificationPassed = status === 'passed'
  ctx.lastVerificationOutput = String(status === 'unavailable'
    ? result?.error || result?.output || ''
    : result?.output || result?.error || '').slice(-8_000)
  if (status === 'unavailable') {
    ctx.verificationUnavailableAtRevision = Number(ctx.writeRevision || 0)
  }
  ctx.verification = {
    status, tool, output: ctx.lastVerificationOutput,
    ...(result?.command ? { command: result.command, cwd: result.cwd } : {}),
    ...(result?.requestedCommand ? { requestedCommand: result.requestedCommand } : {}),
    ...(result?.detected ? { detected: result.detected } : {}),
    ...(result?.outputLog ? { outputLog: result.outputLog, outputLogTruncated: result.outputLogTruncated } : {}),
    ...(result?.outputLogError ? { outputLogError: result.outputLogError } : {}),
    ...(result?.checks ? { checks: result.checks.map(({ command, cwd, detected, exitCode, ok, outputLog }) => ({ command, cwd, detected, exitCode, ok, outputLog })) } : {}),
    ...(ran ? { exitCode: result.exitCode } : {}),
  }
}

function verificationClosed(ctx) {
  return Boolean(ctx?.verificationPassed)
}

function normalizeHostMessage(message, toolNames = TOOL_NAMES) {
  const source = message && typeof message === 'object' ? message : {}
  const nativeCalls = toolCallProtocol.normalizeToolCalls(source.tool_calls, toolNames)
  const normalizedMessage = {
    ...source,
    tool_calls: nativeCalls.map((call) => ({
      id: call.id,
      type: 'function',
      function: {
        name: call.function.name,
        arguments: JSON.stringify(call.function.arguments),
      },
    })),
  }
  return {
    message: normalizedMessage,
    protocol: nativeCalls.length ? 'native' : 'none',
    toolCalls: nativeCalls.map((tc, i) => ({
      id: tc.id || `call_${i}`,
      name: tc.function.name,
      args: tc.function.arguments,
    })),
  }
}

function visibleText(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.map((part) => (part && typeof part === 'object' ? String(part.text || '') : '')).join('')
}

export async function readOpenAiStream(response, opts) {
  if (/application\/json/i.test(response.headers.get('content-type') || '')) {
    const data = await response.json()
    const message = data?.choices?.[0]?.message || {}
    const text = visibleText(message.content)
    if (text && typeof opts.onDelta === 'function') opts.onDelta(text)
    return {
      message: { ...message, content: text },
      streamed: Boolean(text && typeof opts.onDelta === 'function'),
      usage: data?.usage || null,
    }
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('云端流式响应缺少 response body')
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  let streamed = false
  const calls = new Map()
  let done = false
  let usage = null

  const processPayload = (payload) => {
    const line = String(payload || '').trim()
    if (!line || line === '[DONE]') return
    const chunk = JSON.parse(line)
    if (chunk?.usage && typeof chunk.usage === 'object') usage = chunk.usage
    const choice = chunk?.choices?.[0]
    if (!choice) return
    const isDelta = Boolean(choice.delta)
    const data = choice.delta || choice.message || {}
    const text = visibleText(data.content)
    if (text) {
      if (isDelta) {
        content += text
        if (typeof opts.onDelta === 'function') {
          opts.onDelta(text)
          streamed = true
        }
      } else if (!content) {
        content = text
      }
    }
    const rawCalls = Array.isArray(data.tool_calls) ? data.tool_calls : []
    for (let pos = 0; pos < rawCalls.length; pos += 1) {
      const raw = rawCalls[pos]
      const index = Number.isInteger(raw.index) ? raw.index : pos
      const call = calls.get(index) || { id: '', type: 'function', function: { name: '', arguments: '' } }
      if (raw.id) call.id = isDelta ? raw.id : String(raw.id)
      if (raw.type) call.type = raw.type
      const fn = raw.function || {}
      if (typeof fn.name === 'string') {
        call.function.name = isDelta ? call.function.name + fn.name : fn.name
      }
      if (typeof fn.arguments === 'string') {
        call.function.arguments = isDelta
          ? call.function.arguments + fn.arguments
          : fn.arguments
      } else if (fn.arguments && typeof fn.arguments === 'object') {
        call.function.arguments = JSON.stringify(fn.arguments)
      }
      calls.set(index, call)
    }
  }

  const touch = () => {
    if (typeof opts.onStreamActivity === 'function') opts.onStreamActivity()
  }
  const onAbort = () => {
    try {
      reader.cancel(opts.signal?.reason)
    } catch {
      /* ignore */
    }
  }
  if (opts.signal) {
    if (opts.signal.aborted) onAbort()
    else opts.signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    while (!done) {
      const part = await reader.read()
      done = part.done
      if (part.value?.byteLength) touch()
      buffer += decoder.decode(part.value || new Uint8Array(), { stream: !done })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() || ''
      for (const raw of lines) {
        const line = raw.trim()
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') {
          done = true
          break
        }
        if (payload) {
          touch()
          processPayload(payload)
        }
      }
    }
    if (buffer.trim().startsWith('data:')) processPayload(buffer.trim().slice(5))
  } catch (error) {
    rethrowStreamAbort(opts.signal, error)
  } finally {
    opts.signal?.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
  if (opts.signal?.aborted && isModelTimeoutError(opts.signal.reason)) {
    throw opts.signal.reason
  }
  return {
    message: {
      role: 'assistant',
      content,
      tool_calls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call),
    },
    streamed,
    usage,
  }
}

export async function readOllamaStream(response, opts) {
  if (/^application\/json\b/i.test(response.headers.get('content-type') || '')) {
    const data = await response.json()
    const message = data?.message || data?.choices?.[0]?.message || {}
    const text = visibleText(message.content)
    if (text || message.thinking || message.tool_calls?.length) opts.onModelOutput?.()
    opts.onOllamaMetrics?.(data)
    if (text && typeof opts.onDelta === 'function') opts.onDelta(text)
    return {
      message: { ...message, content: text },
      streamed: Boolean(text && typeof opts.onDelta === 'function'),
      usage: data?.usage || (data?.prompt_eval_count != null || data?.eval_count != null
        ? {
            prompt_tokens: Number(data.prompt_eval_count) || 0,
            completion_tokens: Number(data.eval_count) || 0,
            total_tokens: (Number(data.prompt_eval_count) || 0) + (Number(data.eval_count) || 0),
          }
        : null),
    }
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Ollama 流式响应缺少 response body')
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  // Ollama 的 thinking 是逐块增量；message 合并会覆盖成最后一片，
  // 必须单独累加，否则「只有 thinking、没有正文」的轮次拿不到模型的真实意图。
  let thinking = ''
  let toolCalls = []
  let message = null
  let streamed = false
  let usage = null
  let completed = false

  const processLine = (raw) => {
    const line = String(raw || '').trim()
    if (!line) return
    const chunk = JSON.parse(line)
    if (chunk?.error) throw new Error(`Ollama 流式请求失败：${chunk.error}`)
    if (chunk?.done === true) {
      completed = true
      opts.onStreamActivity?.()
      opts.onOllamaMetrics?.(chunk)
    }
    if (chunk?.usage && typeof chunk.usage === 'object') usage = chunk.usage
    if (chunk?.prompt_eval_count != null || chunk?.eval_count != null) {
      const prompt = Number(chunk.prompt_eval_count) || 0
      const completion = Number(chunk.eval_count) || 0
      usage = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
    }
    const part = chunk?.message && typeof chunk.message === 'object' ? chunk.message : null
    if (part) {
      message = { ...message, ...part }
      const text = visibleText(part.content)
      if (text || part.thinking || part.tool_calls?.length) {
        opts.onStreamActivity?.()
        opts.onModelOutput?.()
      }
      if (text) {
        content += text
        if (typeof opts.onDelta === 'function') {
          opts.onDelta(text)
          streamed = true
        }
      }
      if (typeof part.thinking === 'string' && part.thinking) thinking += part.thinking
      if (Array.isArray(part.tool_calls) && part.tool_calls.length) toolCalls = part.tool_calls
    }
    const choice = chunk?.choices?.[0]
    if (!part && choice) {
      const data = choice.delta || choice.message || {}
      const text = visibleText(data.content)
      if (text || data.thinking || data.tool_calls?.length) {
        opts.onStreamActivity?.()
        opts.onModelOutput?.()
      }
      if (text) {
        content += text
        if (typeof opts.onDelta === 'function') {
          opts.onDelta(text)
          streamed = true
        }
      }
      if (typeof data.thinking === 'string' && data.thinking) thinking += data.thinking
      if (Array.isArray(data.tool_calls) && data.tool_calls.length) toolCalls = data.tool_calls
    }
  }

  let done = false
  const onAbort = () => {
    try {
      reader.cancel(opts.signal?.reason)
    } catch {
      /* ignore */
    }
  }
  if (opts.signal) {
    if (opts.signal.aborted) onAbort()
    else opts.signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    while (!done) {
      const part = await reader.read()
      done = part.done
      buffer += decoder.decode(part.value || new Uint8Array(), { stream: !done })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() || ''
      for (const line of lines) processLine(line)
    }
    if (buffer.trim()) processLine(buffer)
  } catch (error) {
    rethrowStreamAbort(opts.signal, error)
  } finally {
    opts.signal?.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
  if (opts.signal?.aborted && isModelTimeoutError(opts.signal.reason)) {
    throw opts.signal.reason
  }
  if (opts.signal?.aborted) throw opts.signal.reason
  if (!completed) throw new Error('Ollama 响应流已中断，未收到完成标记')
  return {
    message: {
      ...(message || {}),
      role: 'assistant',
      content,
      ...(thinking ? { thinking } : {}),
      tool_calls: toolCalls,
    },
    streamed,
    usage,
  }
}

/**
 * @returns {Promise<
 *   | { kind: 'cloud'; url: string; headers: Record<string,string>; model: string; providerName: string }
 *   | { kind: 'ollama'; base: string; model: string }
 *   | { kind: 'none'; error: string }
 * >}
 */
export function resolveChatBackend(preferredModel, preferredMode) {
  const settings = loadChatSettings()
  const model = String(preferredModel || settings?.model || '').trim()
  const requestedMode =
    preferredMode === 'local-mcp' || preferredMode === 'claude-code' ? preferredMode : ''
  const ollamaBase = String(settings?.ollamaBase || DEFAULT_OLLAMA_BASE).replace(/\/$/, '')
  const localPool = new Set(
    [
      ...(Array.isArray(settings?.chatEnabledLocalModels) ? settings.chatEnabledLocalModels : []),
      ...(Array.isArray(settings?.localModelCatalog) ? settings.localModelCatalog : []),
      settings?.localOllamaModel,
      settings?.localModel,
      settings?.ollamaModel,
    ]
      .map((x) => String(x || '').trim())
      .filter(Boolean),
  )
  const localCandidate = String(preferredModel || settings?.localOllamaModel || '').trim()

  // 手选本地模型时按已解析通道硬路由，绝不交给云供应商做名称回退。
  if (requestedMode === 'local-mcp') {
    if (localCandidate && localPool.has(localCandidate)) {
      return { kind: 'ollama', base: ollamaBase, model: localCandidate }
    }
    return {
      kind: 'none',
      error: `所选本地模型「${localCandidate || model}」不在本地启用池，已停止执行；不会改用云模型。`,
    }
  }

  // 兼容未携带 mode 的旧调用：精确命中本地池仍优先走 Ollama。
  if (!requestedMode && localCandidate && localPool.has(localCandidate)) {
    return { kind: 'ollama', base: ollamaBase, model: localCandidate }
  }

  if (model && model !== 'auto') {
    try {
      const resolved = cloudProviders.resolveEnvForModel(model, { fallback: false, settings })
      if (!resolved.error && resolved.env) {
        const apiKey = String(
          resolved.env.ANTHROPIC_API_KEY || resolved.env.ANTHROPIC_AUTH_TOKEN || '',
        ).trim()
        const directInfo = cloudProviders.supportsDirectApi(resolved.providerName)
        const isKnown = directInfo.direct && directInfo.apiBase
        const configuredBase = isKnown
          ? String(directInfo.apiBase).replace(/\/+$/, '')
          : String(resolved.env.ANTHROPIC_BASE_URL || '').replace(/\/+$/, '')
        const anthropicModel = resolved.providerName === 'Anthropic' || /^claude-/i.test(model)
        const effectiveBase = configuredBase || (anthropicModel ? 'https://api.anthropic.com' : '')
        const isGemini =
          /generativelanguage\.googleapis/i.test(effectiveBase) ||
          resolved.providerName === 'Google Gemini'
        const isAnthropicNative =
          anthropicModel && /api\.anthropic\.com/i.test(effectiveBase)
        if (apiKey && isGemini) {
          const root = effectiveBase
            .replace(/\/?models\/?$/i, '')
            .replace(/\/+$/, '')
          const apiModel = String(resolved.model || model).replace(/^models\//i, '')
          return {
            kind: 'gemini',
            url: `${root}/models/${encodeURIComponent(apiModel)}:streamGenerateContent?alt=sse`,
            headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
            model: String(resolved.model || model),
            providerName: String(resolved.providerName || 'Google Gemini'),
          }
        }
        if (apiKey && isAnthropicNative) {
          const tokenAuth = !resolved.env.ANTHROPIC_API_KEY && Boolean(resolved.env.ANTHROPIC_AUTH_TOKEN)
          const anthropicBase = effectiveBase.replace(/\/v1$/i, '')
          return {
            kind: 'anthropic',
            url: `${anthropicBase}/v1/messages`,
            headers: {
              ...(tokenAuth ? { Authorization: `Bearer ${apiKey}` } : { 'x-api-key': apiKey }),
              'anthropic-version': '2023-06-01',
              'Content-Type': 'application/json',
            },
            model: String(resolved.model || model),
            providerName: String(resolved.providerName || 'Anthropic'),
          }
        }
        if (apiKey && effectiveBase && !isGemini) {
          const url = isKnown
            ? `${effectiveBase}/chat/completions`
            : `${effectiveBase}/v1/chat/completions`
          return {
            kind: 'cloud',
            url,
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            model: String(resolved.model || model),
            providerName: String(resolved.providerName || ''),
          }
        }
      }
    } catch {
      /* fall through */
    }
  }

  if (requestedMode === 'claude-code') {
    return {
      kind: 'none',
      error: `所选云模型「${model}」没有可用的云供应商，已停止执行；不会改用本地模型。`,
    }
  }

  const candidate = localCandidate
  if (!candidate) {
    return {
      kind: 'none',
      error: '未指定可用模型：请在设置中启用云端或本地模型后再试。',
    }
  }
  if (localPool.has(candidate)) {
    return { kind: 'ollama', base: ollamaBase, model: candidate }
  }
  return {
    kind: 'none',
    error: `无法解析模型「${candidate}」的执行后端（云端未就绪且不在本地启用池）。`,
  }
}

function isToolsUnsupportedError(status, errText) {
  const t = String(errText || '').toLowerCase()
  if (!t && !(status === 400 || status === 404 || status === 422 || status === 501)) return false
  return (
    /tool[_\s-]?choice|tools?\s+(are\s+)?not\s+supported|does not support\s+tools?|function.?call|unknown.*(tool|function)|invalid.*(tool|function)/i.test(
      t,
    ) ||
    ((status === 400 || status === 422 || status === 501) &&
      /\btools?\b|\bfunctions?\b/i.test(t))
  )
}

function isCloudBackend(kind) {
  return kind === 'cloud' || kind === 'anthropic' || kind === 'gemini'
}

function describeBackend(backend) {
  return isCloudBackend(backend.kind)
    ? `cloud:${backend.model}`
    : `${backend.kind}:${backend.model}`
}

const TRANSIENT_MODEL_STATUSES = new Set([429, 500, 502, 503, 504])
const MAX_RETRY_AFTER_MS = 8_000
const MAX_MODEL_RETRIES = 3

function retryAfterMs(response, attempt) {
  const raw = String(response.headers.get('retry-after') || '').trim()
  if (raw) {
    const seconds = Number(raw)
    const parsed = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - Date.now()
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed <= MAX_RETRY_AFTER_MS ? parsed : null
    }
  }
  return Math.min(2_000, 400 * (2 ** attempt)) + Math.floor(Math.random() * 150)
}

export async function fetchModelResponse(url, init, metrics = {}) {
  const signal = init?.signal
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, init)
    if (
      attempt >= MAX_MODEL_RETRIES ||
      !TRANSIENT_MODEL_STATUSES.has(response.status)
    ) return response
    const delay = retryAfterMs(response, attempt)
    if (delay == null) return response
    metrics.onRetry?.({ attempt: attempt + 1, status: response.status, delayMs: delay })
    try { await response.body?.cancel() } catch { /* release the first response before retrying */ }
    await new Promise((resolve, reject) => {
      const finish = () => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      const timer = setTimeout(finish, delay)
      const onAbort = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        reject(signal.reason || new Error('请求已中止'))
      }
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}

export async function probeOllamaVersion(base, signal) {
  try {
    const response = await fetch(`${String(base || '').replace(/\/+$/, '')}/api/version`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)].filter(Boolean)),
    })
    if (!response.ok) return null
    const data = await response.json()
    return String(data?.version || '').trim() || null
  } catch {
    return null
  }
}

/**
 * @param {any} backend
 * @param {any[]} messages
 * @param {{ toolChoice?: 'auto' | 'required', signal?: AbortSignal, localContextLength?: number|null, disableTools?: boolean, disableThinking?: boolean, temperature?: number, tools?: any[], toolNames?: string[], localOutputSchema?: Record<string, unknown>, onRetry?: (detail: any) => void }} [opts]
 */
async function chatOnce(backend, messages, opts = {}) {
  const toolChoice = opts.toolChoice === 'required' ? 'required' : 'auto'
  const activeTools = Array.isArray(opts.tools) ? opts.tools : TOOLS
  const activeToolNames = Array.isArray(opts.toolNames) ? opts.toolNames : TOOL_NAMES
  const localStartedAt = backend.kind === 'ollama' ? performance.now() : null
  let headersMs = null
  let firstOutputMs = null
  let ollamaMetrics = null
  let ollamaCompleted = false
  const timed = createModelResponseDeadline({
    parent: opts.signal || null,
    headersTimeoutMs: backend.kind === 'ollama'
      ? DEFAULT_LOCAL_RESPONSE_HEADERS_TIMEOUT_MS
      : DEFAULT_RESPONSE_HEADERS_TIMEOUT_MS,
  })
  const streamOpts = {
    ...opts,
    signal: timed.signal,
    onStreamActivity: () => timed.touch(),
    onModelOutput: () => { firstOutputMs ??= Math.round(performance.now() - localStartedAt) },
    onOllamaMetrics: (metrics) => { ollamaMetrics = metrics },
  }
  try {
    const nativeAdapter = getNativeModelAdapter(backend.kind)
    if (nativeAdapter) {
      const body = nativeAdapter.buildRequest(
        messages,
        opts.disableTools ? [] : activeTools,
        toolChoice,
        backend.model,
        {
          // 只有原生 Anthropic 端点（或显式开关）才加 cache_control，兼容代理不受影响
          promptCache: backend.kind === 'anthropic' && shouldUseAnthropicPromptCache(backend.url),
        },
      )
      const res = await fetchModelResponse(backend.url, {
        method: 'POST',
        headers: backend.headers,
        body: JSON.stringify(body),
        signal: timed.signal,
      }, { onRetry: opts.onRetry })
      timed.markHeadersReceived()
      if (!res.ok) {
        const errText = await res.text().catch(() => '')
        if (isToolsUnsupportedError(res.status, errText)) {
          return {
            ok: false,
            toolsUnsupported: true,
            error: `${backend.providerName} 不支持当前工具调用（HTTP ${res.status}）：${errText.slice(0, 220)}`,
          }
        }
        return { ok: false, error: `${backend.providerName} HTTP ${res.status}: ${errText.slice(0, 280)}` }
      }
      const streamedResponse = await nativeAdapter.readStream(res, streamOpts)
      const normalized = normalizeHostMessage(streamedResponse.message, activeToolNames)
      return {
        ok: true,
        message: normalized.message,
        thought: String(normalized.message.content || '').trim(),
        toolCalls: normalized.toolCalls.map((call, index) => ({
          ...call,
          ...(backend.kind === 'gemini' && normalized.message.nativeCallIds?.[index]
            ? { providerCallId: normalized.message.nativeCallIds[index] }
            : {}),
        })),
        protocol: normalized.protocol,
        streamed: streamedResponse.streamed,
        dialect: backend.kind,
        usage: streamedResponse.usage || null,
      }
    }
    if (backend.kind === 'cloud') {
      const res = await fetchModelResponse(backend.url, {
        method: 'POST',
        headers: backend.headers,
        body: JSON.stringify({
          model: backend.model,
          messages,
          ...(opts.disableTools ? {} : {
            tools: activeTools,
            tool_choice: toolChoice,
          }),
          stream: true,
          stream_options: { include_usage: true },
          ...cloudProviders.deepSeekRequestExtras(backend.model),
        }),
        signal: timed.signal,
      }, { onRetry: opts.onRetry })
      timed.markHeadersReceived()
      if (!res.ok) {
        const errText = await res.text().catch(() => '')
        if (isToolsUnsupportedError(res.status, errText)) {
          return {
            ok: false,
            toolsUnsupported: true,
            error: `云端模型不支持 tools（HTTP ${res.status}）：${errText.slice(0, 220)}`,
          }
        }
        return {
          ok: false,
          error: `云端 HTTP ${res.status}: ${errText.slice(0, 280)}`,
        }
      }
      const streamedResponse = await readOpenAiStream(res, streamOpts)
      const msg = streamedResponse.message
      const normalized = normalizeHostMessage(msg, activeToolNames)
      return {
        ok: true,
        message: normalized.message,
        thought: String(normalized.message.content || '').trim(),
        toolCalls: normalized.toolCalls,
        protocol: normalized.protocol,
        streamed: streamedResponse.streamed,
        dialect: 'openai',
        usage: streamedResponse.usage || null,
      }
    }

    const body = {
      model: backend.model,
      messages,
      stream: true,
      keep_alive: '30m',
      options: {
        num_ctx: Math.max(
          1024,
          Math.floor(
            Math.min(
              LOCAL_AGENT_NUM_CTX,
              Number(opts.localContextLength) >= 1024
                ? Number(opts.localContextLength)
                : LOCAL_DIRECT_NUM_CTX,
            ),
          ),
        ),
        // 正常编码低温稳定；验证失败后的修复回合由调用方适度升温，避免固化错误决策。
        temperature: Number.isFinite(Number(opts.temperature))
          ? Math.max(0, Math.min(1, Number(opts.temperature)))
          : 0.2,
      },
    }
    if (opts.disableThinking) body.think = false
    if (opts.localOutputSchema) body.format = opts.localOutputSchema
    if (!opts.disableTools) body.tools = activeTools
    if (toolChoice === 'required' && !opts.disableTools) body.tool_choice = 'required'

    let res
    try {
      res = await fetchModelResponse(`${backend.base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: timed.signal,
      }, { onRetry: opts.onRetry })
    } catch (e) {
      if (isModelTimeoutError(e)) {
        return {
          ok: false,
          error: `本地模型响应超时（${backend.model}）：${
            e instanceof Error ? e.message : String(e)
          }`,
          modelTimings: e?.modelTimings || null,
        }
      }
      return {
        ok: false,
        error: `Ollama 连接失败（${backend.base} / ${backend.model}）：${
          e instanceof Error ? e.message : String(e)
        }。请启动 Ollama 或改用支持 tools 的云端模型。`,
      }
    }
    timed.markHeadersReceived()
    headersMs = Math.round(performance.now() - localStartedAt)
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      if (isToolsUnsupportedError(res.status, errText)) {
        return {
          ok: false,
          toolsUnsupported: true,
          error: `Ollama 模型不支持 tools（${backend.model}）：${errText.slice(0, 200)}`,
        }
      }
      return {
        ok: false,
        error: `Ollama HTTP ${res.status}（${backend.model}）：${errText.slice(0, 200)}`,
      }
    }
    const streamedResponse = await readOllamaStream(res, streamOpts)
    ollamaCompleted = true
    const msg = streamedResponse.message
    if (opts.disableTools) {
      const content = visibleText(msg.content)
      return {
        ok: true,
        message: { ...msg, content, tool_calls: [] },
        thought: content.trim(),
        toolCalls: [],
        protocol: 'none',
        streamed: streamedResponse.streamed,
        dialect: 'ollama',
        usage: streamedResponse.usage || null,
      }
    }
    const normalized = normalizeHostMessage(msg, activeToolNames)
    return {
      ok: true,
      message: normalized.message,
      thought: String(normalized.message.content || '').trim(),
      // 仅供 Host 解析「模型想读什么」；不写入对话、不当作可见答复。
      reasoning: String(msg.thinking || '').trim(),
      toolCalls: normalized.toolCalls,
      protocol: normalized.protocol,
      streamed: streamedResponse.streamed,
      dialect: 'ollama',
      usage: streamedResponse.usage || null,
    }
  } finally {
    timed.dispose()
    if (localStartedAt != null) {
      const milliseconds = (key) => Number.isFinite(ollamaMetrics?.[key]) ? Math.round(ollamaMetrics[key] / 1e6) : null
      projectLogs.appendLogEntry({
        source: 'model', level: ollamaCompleted ? 'INFO' : 'WARN', message: 'ollama-request timing',
        meta: {
          requestId: opts.requestId,
          stage: opts.modelStage || 'generation', model: backend.model, completed: ollamaCompleted,
          headersMs, firstOutputMs, elapsedMs: Math.round(performance.now() - localStartedAt),
          loadMs: milliseconds('load_duration'), promptMs: milliseconds('prompt_eval_duration'),
          generationMs: milliseconds('eval_duration'), promptTokens: ollamaMetrics?.prompt_eval_count,
          abortReason: timed.signal.aborted ? timed.signal.reason?.message : undefined,
        },
      })
    }
  }
}

/**
 * 用用户当前选择的同一个模型识别口语/听写文本的言语行为。
 * 只从当前会话实际可用的动作中选择，不执行工具。
 */
export async function classifyHostTurnIntent(opts) {
  const userLine = String(opts?.userLine || '').trim()
  const model = String(opts?.model || '').trim()
  if (!userLine) return { ok: false, error: '语义意图识别缺少用户文本。' }
  if (!model) return { ok: false, error: '语义意图识别缺少当前模型。' }
  const backend = resolveChatBackend(model, opts?.modelMode)
  if (backend.kind === 'none') {
    return { ok: false, error: backend.error || `无法使用当前模型「${model}」识别意图。` }
  }
  const pending = opts?.hasPendingAgentWork === true
  const completed = opts?.hasCompletedAgentWork === true
  const proposals = Array.isArray(opts?.proposals) ? opts.proposals.slice(0, 6) : []
  const resumableRuns = Array.isArray(opts?.resumableRuns)
    ? opts.resumableRuns.filter((run) => typeof run?.id === 'string' && run.id).slice(0, 8)
    : []
  const routes = [
    ...SEMANTIC_INTENT_LABELS,
    ...(proposals.length ? [...proposals.map((_, index) => `APPLY ${index + 1}`), 'CLARIFY'] : []),
    ...(resumableRuns.length ? [...resumableRuns.map((_, index) => `RESUME ${index + 1}`), 'CLARIFY_RESUME'] : []),
  ]
  const outputSchema = {
    type: 'object',
    properties: { route: { type: 'string', enum: routes } },
    required: ['route'],
    additionalProperties: false,
  }
  const recentContext = slimPriorMessagesForApi(
    Array.isArray(opts?.priorMessages) ? opts.priorMessages : [],
    { keepRecent: 6, charCap: 1_200, totalCharCap: 4_800 },
  )
  const messages = [
    {
      role: 'system',
      content: [
        '你是编程 IDE 的语义意图路由器。用户文本可能来自中文语音听写，包含同音字、漏词、口语倒装或标点缺失。',
        '只根据整句语义和给定会话状态分类；不要回答用户问题，不要补写任务，不要输出解释。',
        '只输出一个 JSON 对象，route 只能选一个完整动作，不能组合多个动作。',
        JSON.stringify(outputSchema),
        'WRITE：明确要求修改、创建、删除、修复、重构代码或把方案落地。',
        'RUN：只要求运行现有项目命令、测试或构建，无需修改工作区文件。',
        'READONLY：询问、解释、分析、评估、查看状态或只要建议/方案，不要求实际改动。',
        'CONTINUE：明确要求接续已有运行。即使上轮已完成也使用此标签，由系统根据记录报告状态。',
        'TOOL：明确要求调用只读工具，但不要求改文件。',
        'CHAT：寒暄、无任务闲聊，或无法从语义确定上述意图。',
        ...(proposals.length ? [
          '明确要求按一个已保存方案实施时，输出 APPLY 加空格和方案序号（从 1 开始）。新任务或仅讨论方案时使用原有标签。',
          '如果用户确实要求实施已有方案但无法确定是哪一个，输出 CLARIFY。要求继续已有运行时优先用 CONTINUE。',
        ] : []),
        ...(resumableRuns.length ? [
          '用户只要求接着做，未特别指向其他任务时用 CONTINUE，系统会接续当前任务。不因存在多条记录而要求选择。',
          '只有用户指向现有运行且目标、当前步骤、模型或时间与候选相符时，选择 RESUME 加候选序号。当前对话中的新建议，仅因存在旧运行也不能选 RESUME。询问进度使用 READONLY。',
          '明确要恢复旧运行但指向不唯一时用 CLARIFY_RESUME。',
        ] : []),
        '不能仅因出现“优化、建议、方案”等名词判为 WRITE；必须存在实际执行/变更的言语行为。',
        '若口语省略宾语但明确要求执行、完成、处理或落实上文的任务、建议、方案，仍属于 WRITE；结合最近对话补足被听写漏掉的指代。',
        '用户提出希望、需要或要求 IDE/项目具备某种新行为、新能力或改变现有行为时，属于待实现的产品要求，应判为 WRITE；即使句子先询问或质疑现状、后半句才提出要求，也以完整语义中的可执行要求为准。',
        '若上文因一个明确前置条件而暂停，且存在未完成状态，用户用完成体说明自己已经处理了该条件并提到同一对象，应判为 CONTINUE；听写把动作词替换成不合上下文的近音词时，按上下文中的前置动作理解。',
      ].join('\n'),
    },
    ...recentContext,
    {
      role: 'user',
      content: [
        '【只分类下面这条新输入】',
        `存在未完成状态：${pending ? '是' : '否'}`,
        `上轮运行已完成：${completed ? '是' : '否'}`,
        `交互模式：${String(opts?.interactionMode || 'agent')}`,
        proposals.length ? `会话中可选的方案：${JSON.stringify(proposals.map((plan, index) => ({
          number: index + 1, objective: String(plan.objective || '').slice(0, 300),
        })))}` : '',
        resumableRuns.length ? `可续任务（最近活动优先）：${JSON.stringify(resumableRuns.map((run, index) => ({
          number: index + 1,
          objective: String(run.objective || '').slice(0, 180),
          step: String(run.step || '').slice(0, 160),
          model: String(run.model || '').slice(0, 80),
          updatedAt: String(run.updatedAt || '').slice(0, 60),
        })))}` : '',
        `用户原话：${userLine}`,
      ].filter(Boolean).join('\n'),
    },
  ]
  const requestOptions = {
    signal: opts.signal,
    requestId: opts.requestId,
    modelStage: 'intent',
    disableTools: true,
    disableThinking: true,
    temperature: 0,
    localContextLength: Math.min(LOCAL_DIRECT_NUM_CTX, Math.max(2048,
      Math.ceil(messages.reduce((sum, { content }) => sum + content.length, 0) / 2))),
    localOutputSchema: outputSchema,
  }
  let answer = ''
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (opts.signal?.aborted) return { ok: false, error: '已停止意图识别。' }
    const round = await chatOnce(backend, messages, requestOptions)
    if (!round.ok) return { ok: false, error: round.error || '当前模型未能完成语义意图识别。' }
    try {
      const response = String(round.message?.content || round.thought || '').trim()
      const parsed = JSON.parse(response.replace(/^```(?:json)?\s*\n([\s\S]+)\n```$/i, '$1'))
      if (parsed && Object.keys(parsed).length === 1 && routes.includes(parsed.route)) {
        answer = parsed.route
        break
      }
    } catch { /* 仅接受当前任务候选集中的结构化动作。 */ }
    messages.at(-1).content += '\n请直接返回一个 JSON 对象，route 必须等于候选中的单个值。'
  }
  if (!answer) {
    projectLogs.appendLogEntry({ source: 'event', level: 'WARN', message: 'agent-intent invalid response',
      meta: { model: backend.model, backend: backend.kind } })
    return { ok: false, error: '当前模型连续未能选出有效的执行动作。请重试，或明确要实施的方案或续跑的任务。' }
  }
  if (resumableRuns.length) {
    const selection = /^RESUME ([1-9]\d*)$/i.exec(answer)
    const run = selection ? resumableRuns[Number(selection[1]) - 1] : null
    if (run) return { ok: true, intent: 'continue', resumeRequestId: run.id }
    if (answer === 'CLARIFY_RESUME') return { ok: true, intent: 'continue', clarifyResume: true }
  }
  if (proposals.length) {
    const selection = /^APPLY ([1-9]\d*)$/i.exec(answer)
    const plan = selection ? proposals[Number(selection[1]) - 1] : null
    if (plan?.id) return { ok: true, intent: 'write', planId: plan.id }
    if (answer === 'CLARIFY') return { ok: true, intent: 'write', clarifyPlan: true }
  }
  return { ok: true, intent: parseSemanticIntentLabel(answer), model: backend.model, backend: backend.kind }
}

function pushAssistantWithTools(messages, round, dialect) {
  // Ollama /api/chat 的 assistant 工具历史要求 function.arguments 保持 JSON 对象。
  // normalizeHostMessage 内部统一为 OpenAI 风格字符串，这里必须按协议边界还原；
  // 仅使用已通过 normalizeToolCalls 严格解析的参数，不修补、不猜测模型输出。
  const toolCalls = dialect === 'ollama'
    ? round.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: {
          name: call.name,
          arguments: JSON.parse(JSON.stringify(call.args)),
        },
      }))
    : round.message.tool_calls
  if (dialect === 'openai') {
    messages.push({
      role: 'assistant',
      content: round.thought || null,
      tool_calls: toolCalls,
    })
  } else {
    messages.push({
      role: 'assistant',
      content: round.thought || '',
      tool_calls: toolCalls,
    })
  }
}

const VERSIONED_WORKSPACE_READS = new Set(['read_file', 'list_dir', 'glob', 'code_search'])
const WORKSPACE_WALK_EXCLUDED = new Set([
  '.git', 'node_modules', '.claudecode', 'dist', 'build', 'coverage',
  '.playwright-browsers', '.venv', 'venv', '__pycache__',
])

/**
 * 按 basename 在工作区动态查找同名文件（非硬编码路径表）。
 * 供 file-not-found 提示与任务链续作使用；跳过常见生成/依赖目录。
 */
export function findWorkspaceFilesByBasename(root, requested, { limit = 6, maxScan = 8_000 } = {}) {
  const rel = String(requested || '').replace(/^[/\\]+/, '').replace(/\\/g, '/')
  const base = path.posix.basename(rel)
  if (!base || base === '.' || base === '..') return []
  const absRoot = resolveSafeHostPath(root, '.') || root
  let rootReal
  try {
    rootReal = fs.realpathSync(absRoot)
  } catch {
    return []
  }
  const matches = []
  let scanned = 0
  const walk = (dir) => {
    if (matches.length >= limit || scanned >= maxScan) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (matches.length >= limit || scanned >= maxScan) return
      if (entry.isSymbolicLink()) continue
      const child = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (WORKSPACE_WALK_EXCLUDED.has(entry.name)) continue
        walk(child)
        continue
      }
      if (!entry.isFile()) continue
      scanned += 1
      if (entry.name !== base) continue
      const workspaceRel = path.relative(rootReal, child).replace(/\\/g, '/')
      if (!workspaceRel || workspaceRel === rel || workspaceRel.startsWith('..')) continue
      matches.push(workspaceRel)
    }
  }
  walk(rootReal)
  return matches
}

function isExistingHostFile(root, rel) {
  if (typeof rel !== 'string' || !rel) return false
  const absolute = resolveSafeHostPath(root, rel)
  if (!absolute) return false
  try { return fs.statSync(absolute).isFile() } catch { return false }
}

function confirmedReadAlternatives(root, requested, candidates) {
  const fromKnown = [...new Set(candidates)].filter((candidate) => {
    if (candidate === requested || path.posix.basename(candidate) !== path.posix.basename(requested)) return false
    return isExistingHostFile(root, candidate)
  })
  const fromWalk = findWorkspaceFilesByBasename(root, requested, { limit: 6 })
  return [...new Set([...fromKnown, ...fromWalk])].slice(0, 6)
}

/** 每个缺失路径须有后续的同名文件证据，空检索和无关匹配不算定位。 */
export function discoveryAfterMissingPaths(toolTrace = []) {
  const list = Array.isArray(toolTrace) ? toolTrace : []
  const misses = new Map()
  list.forEach((entry, index) => {
    if (!entry?.previousAttempt && entry?.errorCode === 'file-not-found' && entry.path) misses.set(entry.path, index)
  })
  return [...misses].every(([missing, index]) => list.slice(index + 1).some((entry) =>
    entry?.ok === true && (entry.discoveryPaths || []).some((found) =>
      found !== missing && path.posix.basename(found) === path.posix.basename(missing),
    ),
  ))
}

/**
 * 从工具轨迹提取「不存在路径 → 工作区同名候选」映射（基于真实 file-not-found 结果，无硬编码表）。
 */
export function missingPathRedirects(toolTrace = []) {
  const redirects = []
  const seen = new Set()
  for (const entry of Array.isArray(toolTrace) ? toolTrace : []) {
    if (entry?.previousAttempt || entry?.errorCode !== 'file-not-found' || !entry.path) continue
    if (seen.has(entry.path)) continue
    seen.add(entry.path)
    const suggested = [...new Set((entry.suggestedPaths || []).map((rel) => String(rel || '').replace(/\\/g, '/')).filter(Boolean))]
    if (!suggested.length) continue
    const confirmedRead = suggested.filter((rel) =>
      toolTrace.some((item) =>
        item?.ok === true &&
        item.tool === 'read_file' &&
        String(item.path || '').replace(/\\/g, '/') === rel,
      ),
    )
    redirects.push({ missing: entry.path, suggested, confirmedRead })
  }
  return redirects
}

/** 只读查看类 shell 命令（看代码/列目录/查历史），不修改工作区。 */
const READ_ONLY_SHELL_BINS = new Set([
  'cat', 'head', 'tail', 'sed', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'awk', 'cut', 'sort',
  'uniq', 'ls', 'find', 'wc', 'nl', 'file', 'stat', 'pwd', 'which', 'type', 'echo', 'du', 'tree',
])
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'blame', 'rev-parse', 'ls-files', 'cat-file', 'grep',
])

/**
 * run_command 是否只是只读查看（sed/head/grep/ls/git diff…）。
 * 漏判的后果：写盘后模型可以用 sed 原地重读同一文件 20 轮，
 * 这些轮次既不算探索、也不产生证据，直到撞上工具轮次上限（日志实证 deepseek 34 轮）。
 */
export function isReadOnlyShellCommand(command) {
  const text = String(command || '').trim()
  if (!text) return false
  const segments = text.split(/&&|\|\||[;|]/).map((part) => part.trim()).filter(Boolean)
  if (!segments.length) return false
  return segments.every((segment) => {
    // 重定向/命令替换可能写文件，保守地不当作只读。
    if (/[>`]/.test(segment)) return false
    const tokens = segment.split(/\s+/)
    let index = 0
    while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index += 1
    const bin = path.posix.basename(tokens[index] || '').replace(/^["']|["']$/g, '')
    if (!bin) return false
    if (bin === 'git') return READ_ONLY_GIT_SUBCOMMANDS.has(tokens[index + 1] || '')
    if (!READ_ONLY_SHELL_BINS.has(bin)) return false
    if (bin === 'sed' && tokens.some((token) => token === '-i' || token.startsWith('--in-place'))) return false
    if (bin === 'find' && tokens.some((token) => ['-delete', '-exec', '-execdir', '-ok'].includes(token))) return false
    if ((bin === 'sort' || bin === 'uniq') && tokens.some((token) => token === '-o' || token.startsWith('--output'))) return false
    return true
  })
}

const SHELL_MISSING_BIN_HINTS = {
  python: '本机没有 `python`；请改用 `python3`（或项目虚拟环境里的解释器）。',
  python2: '本机没有 `python2`；请改用 `python3`。',
  pip: '本机没有 `pip`；请改用 `python3 -m pip`。',
}

/**
 * run_command 失败后给出可执行的下一步，避免模型在同一条命令上反复试错。
 * 日志实证：`python - <<'PY'` 报 command not found 后模型改用 python3 才继续；
 * 把这条经验直接附在结果里，比让模型自己猜省一轮。
 */
export function commandFailureHint(command, result) {
  if (!result || result.ok !== false) return ''
  const output = String(result.output || '')
  const missing = output.match(/command not found:\s*([\w.+-]+)/i)
  if (missing) {
    const bin = missing[1]
    return SHELL_MISSING_BIN_HINTS[bin] ||
      `PATH 中没有 \`${bin}\`；先用 \`command -v ${bin}\` 确认，或换用项目声明的等价入口。`
  }
  if (isReadOnlyShellCommand(command) && /No such file or directory/i.test(output)) {
    return '读取的路径不存在；先用 list_dir / code_search 确认实际路径，不要猜测目录层级。'
  }
  return ''
}

/**
 * 本轮是否「只检索/只读、无成功改写」。
 * 必须至少有一次真实检索/读取；纯 todo_write 不算探索空转（留给轮次上限处理）。
 * 只读 shell 命令（sed/grep/head…）与 read_file 同类，写盘后重复使用同样会绕开推进检查。
 */
export function isExploreOnlyRound(calls = [], results = []) {
  if (!Array.isArray(calls) || !calls.length) return false
  let sawSuccessfulMutation = false
  let sawExplore = false
  for (let i = 0; i < calls.length; i++) {
    const name = String(calls[i]?.name || '')
    const result = results[i]
    if (isHostMutationTool(name)) {
      if (result?.ok !== false) sawSuccessfulMutation = true
      continue
    }
    if (
      VERSIONED_WORKSPACE_READS.has(name) ||
      name === 'get_diagnostics' ||
      name === 'git_status' ||
      name.startsWith('mcp__')
    ) {
      sawExplore = true
      continue
    }
    if (name === 'todo_write') continue
    if (name === 'run_tests' || name === 'run_command') {
      if (result?.errorCode === 'verification-unavailable' || result?.ok === false) continue
      if (name === 'run_command' && isReadOnlyShellCommand(calls[i]?.args?.command)) {
        sawExplore = true
        continue
      }
      return false
    }
    return false
  }
  return !sawSuccessfulMutation && sawExplore
}

/**
 * 只读问答是否已有足够工作区证据，可强制收口作答（Cursor 规范：探索够了应 synthesize，
 * 而不是撞 tool-turn-limit 无答案）。
 */
export function hasEnoughReadonlyExploreEvidence(toolTrace = []) {
  const ok = (Array.isArray(toolTrace) ? toolTrace : []).filter((item) => item?.ok !== false)
  const readPaths = new Set(
    ok
      .filter((item) => item.tool === 'read_file' && item.path)
      .map((item) => String(item.path).replace(/\\/g, '/')),
  )
  const listed = ok.some((item) => item.tool === 'list_dir' || item.tool === 'glob')
  const searched = ok.some((item) => item.tool === 'code_search')
  return (searched && readPaths.size >= 1) || readPaths.size >= 3 || (listed && readPaths.size >= 2)
}

/**
 * 用真实 todos / toolTrace / 写入集拼装待办推进提示（禁止硬编码业务路径）。
 */
export function workProgressNudgeLines({
  todos = [],
  toolTrace = [],
  writtenPaths = [],
  verification = null,
  taskProgress = '',
  mcpRuntime = false,
  heading = '【待办推进】',
} = {}) {
  const unfinished = (Array.isArray(todos) ? todos : []).filter((item) => item?.status !== 'completed')
  const current =
    unfinished.find((item) => item.status === 'in_progress') ||
    unfinished.find((item) => item.status === 'pending')
  const readable = [...new Set(
    (Array.isArray(toolTrace) ? toolTrace : [])
      .filter((entry) => entry?.ok === true && entry.tool === 'read_file' && entry.path)
      .map((entry) => String(entry.path).replace(/\\/g, '/')),
  )].slice(0, 10)
  const written = [...(writtenPaths instanceof Set ? writtenPaths : writtenPaths || [])]
    .map((rel) => String(rel || '').replace(/\\/g, '/'))
    .filter(Boolean)
    .slice(0, 8)
  const verificationUnavailable = verification?.status === 'unavailable'
  return [
    `${heading}禁止继续空转说明或重复只读检索；必须调用工具推进。`,
    taskProgress ? `任务账本：${taskProgress}` : '',
    current
      ? `当前应推进：${current.id} ${current.title}（${current.status}）`
      : unfinished.length
        ? `未完成：${unfinished.map((item) => `${item.id} ${item.title}`).join('；')}`
        : '',
    readable.length ? `已读取可用路径：${readable.join('、')}` : '',
    written.length ? `已写入：${written.join('、')}` : '',
    verificationUnavailable
      ? `验证环境不可用：${String(verification?.output || verification?.error || '').slice(0, 240)}。不要重复 run_tests；完成可落地代码后更新待办并标明验证阻塞。`
      : '对真实路径执行 search_replace/write_file/multi_edit，或将已完成项标为 completed。',
    mcpRuntime ? '外部只读可用 mcp__ 工具；工作区改动仍走内置文件工具。' : '',
  ].filter(Boolean)
}

/** 把已读行号压缩成「1-120、200-260」形式，供证据摘要展示。 */
function coverageRanges(lengths) {
  const offsets = [...(lengths instanceof Map ? lengths.keys() : [])]
    .filter((value) => Number.isFinite(Number(value)))
    .map(Number)
    .sort((a, b) => a - b)
  /** @type {Array<[number, number]>} */
  const ranges = []
  for (const offset of offsets) {
    const last = ranges[ranges.length - 1]
    if (last && offset <= last[1] + 1) last[1] = Math.max(last[1], offset)
    else ranges.push([offset, offset])
  }
  return ranges.map(([from, to]) => (from === to ? `${from + 1}` : `${from + 1}-${to + 1}`))
}

/**
 * 收口用的“证据摘要”：模型已经读过/搜过/写过什么，验证结果如何。
 * 只展示事实，不替模型判定待办完成；用于打破「反复重读同一文件」的死循环。
 */
/**
 * 本地模型常把检索写成 `def foo in app/x.py`；code_search 的 schema 只有 query，
 * 整串当字面量检索必然空，模型随后会反复重读整个文件。剥离「in 路径」还原真实检索词。
 */
export function normalizeCodeSearchQuery(query) {
  const raw = String(query ?? '').trim()
  const scoped = raw.match(/^(.+?)\s+in\s+([\w./\\-]+\.[A-Za-z0-9]+)$/i)
  return scoped ? scoped[1].trim() : raw
}

export function evidenceDigestLines({
  todos = [],
  writtenPaths = [],
  verification = null,
  coverage = new Map(),
  searches = [],
  commands = [],
  taskProgress = '',
} = {}) {
  const unfinished = (Array.isArray(todos) ? todos : []).filter((item) => item?.status !== 'completed')
  const current = unfinished.find((item) => item.status === 'in_progress') ||
    unfinished.find((item) => item.status === 'pending')
  const readSummary = [...(coverage instanceof Map ? coverage.entries() : [])]
    .map(([file, state]) => ({
      file: String(file || '').replace(/\\/g, '/'),
      ranges: coverageRanges(state?.lengths),
    }))
    .filter(({ file, ranges }) => file && ranges.length)
    .slice(0, 6)
    .map(({ file, ranges }) => `${file} 第 ${ranges.slice(0, 8).join('、')} 行`)
  const searchSummary = (Array.isArray(searches) ? searches : [])
    .slice(-6)
    .filter((item) => item?.query)
    .map((item) => `「${String(item.query).slice(0, 80)}」${
      Number(item.hits) > 0 ? `命中 ${Number(item.hits)} 个文件` : '无命中'
    }`)
  const written = [...new Set(
    (writtenPaths instanceof Set ? [...writtenPaths] : Array.isArray(writtenPaths) ? writtenPaths : [])
      .map((rel) => String(rel || '').replace(/\\/g, '/'))
      .filter(Boolean),
  )].slice(0, 8)
  const commandSummary = (Array.isArray(commands) ? commands : [])
    .map((command) => String(command || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(-6)
  const verifyPassed = verification?.status === 'passed'
  return [
    '【证据摘要】下面是本步已经获得的真实工作区证据，不要重复读取同一范围：',
    taskProgress ? `任务账本：${taskProgress}` : '',
    current ? `当前待办：${current.id} ${current.title}（${current.status}）` : '',
    readSummary.length ? `已读取：${readSummary.join('；')}` : '',
    searchSummary.length ? `已检索：${searchSummary.join('；')}` : '',
    commandSummary.length ? `已执行的只读命令：${commandSummary.join('；')}` : '',
    written.length ? `已写入（已保留在工作区）：${written.join('、')}` : '',
    verification
      ? `最近验证：${verification.tool || '验证'} ${verifyPassed ? '通过' : String(verification.status || '')}${
          verification.command ? `（${String(verification.command).slice(0, 160)}）` : ''
        }`
      : '',
    '现在只允许两种回复：',
    '1) 若上述证据已覆盖当前待办，立即 todo_write 把当前项标为 completed，并开始下一项；',
    '2) 若仍有具体缺口，直接用 search_replace / write_file / multi_edit 补上，或在回复中写明缺哪段代码、哪个文件。',
    '禁止再次 read_file / code_search / 重复的 sed、grep 等只读命令读取同一文件或范围。',
  ].filter(Boolean)
}

function toolDiscoveryPaths(name, result) {
  if (result?.ok !== true) return []
  if (name === 'code_search') return codeSearchResultPaths(result).slice(0, 24)
  if (name === 'glob') return (result.matches || []).slice(0, 24)
  if (name === 'read_file' && result.path) return [result.path]
  if (name === 'list_dir') return (result.entries || [])
    .filter(({ type }) => type === 'file').slice(0, 24)
    .map(({ name }) => path.posix.join(result.path, name))
  return []
}

function workspaceEvidenceSignature(call, result) {
  if (result?.ok !== true) return null
  // sed/grep/head 这类只读命令也是“看代码”：同一命令同一输出重复执行不应算新证据，
  // 否则模型可以靠反复 sed 绕开空转判定并把轮次耗尽。
  if (call.name === 'run_command') {
    const command = String(call.args?.command || '').trim()
    if (!isReadOnlyShellCommand(command)) return null
    return contentFingerprint(JSON.stringify(['run_command', command, String(result.output || '')]))
  }
  if (!VERSIONED_WORKSPACE_READS.has(call.name)) return null
  const data = call.name === 'code_search'
    ? [result.files, result.ripgrep, result.semantic, result.graph?.files]
    : { ...result, ...(result.path ? { path: path.posix.normalize(result.path) } : {}) }
  return contentFingerprint(JSON.stringify([call.name, data]))
}

function hasUnseenReadLines(coverage, result, version) {
  const file = path.posix.normalize(result.path)
  let current = coverage.get(file)
  if (current?.version !== version || !current) {
    current = { version, lengths: new Map() }
    coverage.set(file, current)
  }
  if (result.offset >= result.lineCount) return false
  let unseen = false
  for (const [index, line] of String(result.content || '').split('\n').entries()) {
    const offset = result.offset + index
    if ((current.lengths.get(offset) ?? -1) < line.length) {
      current.lengths.set(offset, line.length)
      unseen = true
    }
  }
  return unseen
}

function pushToolResults(messages, calls, results, dialect, workspaceRoot, reused = [], keepRecent = TOOL_RESULT_KEEP_RECENT) {
  keepRecent = Math.max(1, Number(keepRecent) || TOOL_RESULT_KEEP_RECENT)
  // 本轮开始前上下文里仍可见的 tool 结果；用于区分「重复读取仍可见的证据」和
  // 「证据已被清空/压缩后的重新读取」。后者是把内容恢复到窗口，不算空转。
  const visibleBefore = new Set(
    messages.filter(({ role }) => role === 'tool').map(({ content }) => String(content || '')),
  )
  const restored = []
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i]
    const result = results[i]
    const raw = stringifyToolResult(result)
    const packed = maybeOffloadToolResult(workspaceRoot, call.name, raw)
    restored.push(Boolean(reused[i] && !visibleBefore.has(packed.content)))
    const retainedSlots = keepRecent - (calls.length - i)
    const alreadyVisible = reused[i] && retainedSlots > 0 &&
      messages.filter(({ role }) => role === 'tool').slice(-retainedSlots)
        .some((message) => message.content === packed.content)
    const content = alreadyVisible ? stringifyToolResult({
      ok: true, reusedEvidence: true, path: result.path, nextOffset: result.nextOffset,
      note: '该范围的实际结果与本次上下文中的记录一致，请使用上一份结果。',
    }) : packed.content
    if (dialect === 'openai' || dialect === 'anthropic') {
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content,
      })
    } else {
      messages.push({
        role: 'tool',
        tool_name: call.name,
        tool_call_id: dialect === 'gemini' ? call.providerCallId : call.id,
        content,
      })
    }
  }
  clearStaleToolResults(messages, { keepRecent })
  return { restored }
}

function toolArgHint(call) {
  if (call.name === 'code_search') return String(call.args?.query || '').slice(0, 60)
  if (
    call.name === 'read_file' ||
    call.name === 'write_file' ||
    call.name === 'search_replace' ||
    call.name === 'apply_patch' ||
    call.name === 'delete_file' ||
    call.name === 'list_dir'
  ) {
    return String(call.args?.path || '')
  }
  if (call.name === 'move_file') return `${call.args?.from || ''} → ${call.args?.to || ''}`
  if (call.name === 'glob') return String(call.args?.pattern || '').slice(0, 120)
  if (call.name === 'multi_edit') return `${Array.isArray(call.args?.edits) ? call.args.edits.length : 0} edits`
  if (call.name === 'todo_write') return `${Array.isArray(call.args?.items) ? call.args.items.length : 0} items`
  if (call.name === 'run_command') return String(call.args?.command || '').slice(0, 80)
  if (call.name === 'run_tests') return 'auto'
  if (call.name === 'get_diagnostics') return 'lint'
  if (call.name === 'git_status') return 'git'
  return ''
}

/**
 * @param {{
 *   userLine: string,
 *   priorMessages?: Array<{ role: string, content: string }>,
 *   model?: string,
 *   maxTurns?: number,
 *   requestId?: string,
 *   contextAppendix?: string,
 *   requireAppliedWrite?: boolean,
 *   resumePendingAgentWork?: boolean,
 *   resumeTransientFailure?: boolean,
 *   allowedMcpServers?: string[],
 *   captureFinalResponse?: boolean,
 *   onDelta?: (chunk: string) => void,
 *   onToolEvent?: (ev: { type: 'tool', name: string, arg?: string, path?: string, status: 'running'|'ok'|'fail', output?: string }) => void,
 * }} opts
 */
export async function runHostAgentLoop(opts) {
  const runStartedAt = Date.now()
  const workspaceDir = loadWorkspace()
  if (!workspaceDir) return { ok: false, content: '', error: '未选择工作区' }
  const root = path.resolve(workspaceDir)
  if (opts.workspaceRoot && path.resolve(opts.workspaceRoot) !== root) {
    return { ok: false, content: '', error: '请切回任务原工作区后继续' }
  }
  const pendingMcp = (opts.resumePendingAgentWork || opts.recoverProgress) && opts.resumeState?.pendingMcpInvocation
  if (pendingMcp) {
    return { ok: false, content: '', errorType: 'mcp-outcome-unknown',
      error: `MCP「${pendingMcp.tool}」的上一调用结果未确认。请先在原 MCP 服务核对执行结果。` }
  }
  const diskMode = readInteractionMode(root)
  // Cursor 对齐：有回合策略时优先；否则回落底栏磁盘模式
  const hasTurnGate =
    typeof opts.allowWrites === 'boolean' ||
    typeof opts.autoApplyWrites === 'boolean' ||
    Boolean(opts.readOnlyTurn)
  /** @type {string} */
  let mode = diskMode
  if (hasTurnGate) {
    const allowWrites = opts.allowWrites !== false && !opts.readOnlyTurn
    const autoApplyWrites = allowWrites && opts.autoApplyWrites === true
    if (!allowWrites) mode = 'ask'
    else if (!autoApplyWrites) mode = 'plan'
    else mode = 'agent'
  }
  const requireAppliedWrite = opts.requireAppliedWrite === true || Boolean(opts.boundPlan)

  const preferredModel = String(opts.model || opts.orchestratorModel || '').trim()
  let backend = resolveChatBackend(preferredModel, opts.modelMode)
  if (backend.kind === 'none') {
    return { ok: false, content: '', error: backend.error || '无可用模型后端' }
  }

  const requestId = String(opts.requestId || '').trim()
  const requestController = new AbortController()
  const cancelState = { cancelled: false, controller: requestController, cancelSource: '' }
  if (requestId) activeHost.set(requestId, cancelState)
  let modelContextLength = null
  let modelToolCapability
  let modelDigest = ''
  let ollamaVersion = null
  const settings = loadChatSettings()
  try {
    const local = backend.kind === 'ollama'
    const capability = await resolveModelCapabilities({
      modelId: backend.model,
      pool: local ? 'local' : 'cloud',
      providerName: backend.providerName,
      settings,
      signal: requestController.signal,
      ...(local ? { ollamaBase: backend.base } : {}),
    })
    modelContextLength = local
      ? (capability.contextLength
        ? Math.min(LOCAL_AGENT_NUM_CTX, capability.contextLength)
        : LOCAL_AGENT_NUM_CTX)
      : capability.contextLength || null
    modelToolCapability = capability.capabilities?.tools
    modelDigest = String(capability.digest || '').trim()
    if (local && !modelDigest) {
      const catalog = await listOllamaModelsWithCapabilities(backend.base, { refreshShow: false })
      const matched = (catalog.models || []).find((item) => item.name === backend.model)
      modelDigest = String(matched?.digest || '').trim()
    }
  } catch {
    if (backend.kind === 'ollama') modelContextLength = LOCAL_AGENT_NUM_CTX
    // Cloud models use provider capability or caller override when available.
  }
  if (backend.kind === 'ollama') {
    ollamaVersion = await probeOllamaVersion(backend.base, requestController.signal)
  }
  const timeoutStatusLabel = () => backend.kind === 'ollama'
    ? `本地模型响应超时（${ollamaVersion ? `Ollama ${ollamaVersion} 在线` : 'Ollama 健康状态未确认'}）`
    : '云端模型响应超时'
  // 把“没加载完 / 没首响应 / 流式卡住”分开显示，避免所有超时都叫同一句话。
  const formatModelTimings = (timings) => {
    if (!timings || typeof timings !== 'object') return ''
    const parts = []
    if (timings.headersMs != null) parts.push(`响应头 ${timings.headersMs}ms`)
    else if (timings.phase === 'headers') parts.push('未收到响应头')
    if (timings.idleMs != null) parts.push(`流式空闲 ${timings.idleMs}ms`)
    return parts.length ? `（${parts.join('，')}）` : ''
  }
  if (modelToolCapability === false) {
    if (requestId) activeHost.delete(requestId)
    return {
      ok: false,
      content: '',
      error: `模型「${backend.model}」在能力注册表中未声明工具调用支持；Host 工具环已停止本轮，请改用支持 tools 的模型或更新能力覆盖。`,
      model: backend.model,
      backend: backend.kind,
    }
  }
  let mcpRuntime = null
  const resumablePlan = opts.resumePendingAgentWork === true || opts.recoverProgress === true
  const investigation = mode === 'ask' && opts.turnIntent === 'readonly'
  const readOnlyPlan = mode === 'ask' && resumablePlan && opts.interactionMode === 'agent'
  const gitAvailable = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: root, encoding: 'utf8', timeout: 2500,
  }).stdout?.trim() === 'true'
  let activeTools = hostToolsForMode(mode)
  if (!gitAvailable) activeTools = activeTools.filter((tool) => tool.function.name !== 'git_status')
  if (readOnlyPlan) activeTools.push(TOOLS.find((tool) => tool.function.name === 'todo_write'))
  let activeToolSchemas = Object.fromEntries(
    activeTools.map((tool) => [tool.function.name, tool.function.parameters]),
  )
  let activeToolNames = Object.keys(activeToolSchemas)
  const mcpScope = resolveHostMcpScope({
    requestedServers: opts.allowedMcpServers,
    userLine: opts.mcpIntentText ?? opts.userLine,
    configPath: settings.mcpConfigAbsolutePath,
  })
  const allowedMcpServerIds = mcpScope.servers
  if (mcpScope.outsideScope?.length) {
    if (requestId) activeHost.delete(requestId)
    return { ok: false, content: '', error: `当前步骤未授权 MCP：${mcpScope.outsideScope.join('、')}` }
  }
  if (mcpScope.explicit && !allowedMcpServerIds.length) {
    if (requestId) activeHost.delete(requestId)
    return { ok: false, content: '', error: '当前任务明确请求 MCP，但没有已配置的 MCP 服务器。' }
  }
  if (allowedMcpServerIds.length) {
    try {
      mcpRuntime = await connectHostMcpRuntime({
        workspaceRoot: root,
        mcpConfigAbsolutePath: settings.mcpConfigAbsolutePath || '',
        allowedMcpServerIds,
        signal: requestController.signal,
      })
      const unavailable = mcpScope.required.filter((id) => !mcpRuntime.toolServers.has(id))
      if (!mcpRuntime.tools.length || unavailable.length) {
        await mcpRuntime.close()
        mcpRuntime = null
        if (requestId) activeHost.delete(requestId)
        return {
          ok: false,
          content: '',
          error: `已选择 MCP（${(unavailable.length ? unavailable : allowedMcpServerIds).join('、')}），但没有可供 Host 调用的只读工具。请检查 MCP 健康状态；写文件仍须使用 IDE 内置编辑工具。`,
        }
      }
      activeTools = [...activeTools, ...mcpRuntime.tools]
      activeToolSchemas = Object.fromEntries(
        activeTools.map((tool) => [tool.function.name, tool.function.parameters]),
      )
      activeToolNames = Object.keys(activeToolSchemas)
    } catch (error) {
      if (requestId) activeHost.delete(requestId)
      return {
        ok: false,
        content: '',
        error: `Host MCP 连接失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }
  const closeMcpRuntime = async () => {
    const runtime = mcpRuntime
    mcpRuntime = null
    if (runtime) await runtime.close()
  }
  const requestedContextLength = Number(opts.contextLength)
  if (Number.isFinite(requestedContextLength) && requestedContextLength >= 1_024) {
    modelContextLength = modelContextLength
      ? Math.min(modelContextLength, Math.floor(requestedContextLength))
      : Math.floor(requestedContextLength)
  }
  const emit = (chunk) => {
    if (!chunk) return
    opts.onDelta?.(chunk)
  }
  const emitTool = (ev) => {
    if (!ev || typeof opts.onToolEvent !== 'function') return
    try {
      opts.onToolEvent(ev)
    } catch {
      /* ignore bridge errors */
    }
  }

  /** @type {{ path: string, content: string }[]} */
  const deferredWrites = []
  /** @type {Set<string>} */
  const writtenPaths = new Set()
  /** @type {Set<string>} */
  const readPaths = new Set()
  const readSnapshots = new Map()
  const priorPlan = normalizeTodoPlan(resumablePlan && opts.resumeState?.todos?.length
    ? opts.resumeState.todos
    : opts.boundPlan?.steps.map(({ id, title }) => ({ id, title, status: 'pending' })))
  const resumeConflicts = []
  const rollbackSnapshots = mode === 'agent' && (resumablePlan || opts.resumeTransientFailure === true)
    ? loadResumableRollbackSnapshots({ requestId, root, dataDir: opts.checkpointDataDir || PROJECT_DATA_DIR, conflicts: resumeConflicts })
    : new Map()
  for (const rel of rollbackSnapshots.keys()) writtenPaths.add(rel)
  const confirmedAppliedPaths = new Set()
  // 任务状态的唯一真相源：待办 + 每步证据 + 空转预算 + 已落盘写入版本。
  // 所有执行入口都通过 resumeState.taskProgress 恢复同一份账本。
  const taskProgress = createTaskProgressLedger({
    todos: priorPlan.items || [],
    previous: resumablePlan ? opts.resumeState?.taskProgress : null,
  })
  if (resumablePlan) {
    for (const rel of taskProgress.confirmedAppliedPaths) confirmedAppliedPaths.add(rel)
  }
  const resumedWriteRevision = resumablePlan
    ? Math.max(0, Math.floor(Number(
        opts.resumeState?.writeRevision ?? taskProgress.writeRevision,
      ) || 0))
    : 0
  const effectiveContextLength = modelContextLength || Number(opts.contextLength) || 8_192
  const readMaxChars = Math.max(2_000, Math.min(16_000, Math.floor(effectiveContextLength * 4 * 0.25)))
  /** @type {Array<{ path: string, before?: string, after?: string, checkpointBefore?: string, beforeTruncated?: boolean, afterTruncated?: boolean, isNewFile?: boolean }>} */
  const filePatches = []
  const ctx = {
    root,
    userLine: String(opts.userLine || ''),
    mode,
    boundPlan: opts.boundPlan,
    proposal: mode !== 'agent' ? opts.resumeState?.proposal : undefined,
    deferredWrites,
    writtenPaths,
    readPaths,
    readSnapshots,
    readCoverage: new Map(),
    readWindows: new Map(),
    rollbackSnapshots,
    confirmedAppliedPaths,
    readMaxChars,
    filePatches,
    ranVerify: false,
    verificationPassed: false,
    lastVerificationOutput: '',
    verificationUnavailableAtRevision: -1,
    verification: null,
    writeRevision: resumedWriteRevision,
    taskProgress,
    requestId,
    requestSignal: requestController.signal,
    mcpRuntime,
    todos: priorPlan.items || [],
    checkpointDataDir: opts.checkpointDataDir,
    checkpointId: rollbackSnapshots.size || resumeConflicts.length ? requestId : undefined,
    editRecoveryPaths: new Set(),
    identifierSearches: new Map(),
    codeSearches: new Map(),
    codeSearchResults: new Map(),
    codeSearchCounts: new Map(),
    lastFailedVerificationCommand: resumablePlan && opts.resumeState?.verification?.status !== 'unavailable' &&
      opts.resumeState?.verification?.tool === 'run_command' &&
      opts.resumeState.verification.command ? {
        command: opts.resumeState.verification.requestedCommand || opts.resumeState.verification.command,
        cwd: opts.resumeState.verification.cwd,
      } : null,
  }
  const appliedObjectivePaths = () => [
    ...new Set([...writtenPaths, ...confirmedAppliedPaths]),
  ]
  const hasAppliedObjective = () => appliedObjectivePaths().length > 0
  const changedAfterWrite = () => [...rollbackSnapshots].filter(([rel, snapshot]) => {
    const abs = resolveSafeHostPath(root, rel)
    if (!abs) return true
    try {
      const actual = fs.existsSync(abs) ? contentFingerprint(fs.readFileSync(abs)) : null
      return actual !== snapshot.lastWrittenFingerprint
    } catch {
      return true
    }
  }).map(([rel]) => rel)

  const systemConstraint = String(opts.systemConstraint || '').trim()
  // 写盘/只读规则优先 systemConstraint（turn-policy 单源）；无约束时才用 mode 兜底
  const modeWriteFallback = systemConstraint
    ? ''
    : mode === 'ask'
      ? 'Ask：只读；禁止所有文件修改工具和 run_tests；run_command 仅只读探测。'
      : mode === 'plan' || mode === 'propose'
        ? 'Plan：用 search_replace / write_file / apply_patch / multi_edit 提出改动（暂存待 Accept）；搜索和读取工具用于调查。'
        : [
            'Agent：仅当本轮用户明确要求修改时才使用文件修改工具；纯问答禁止写盘。',
            '把同一任务涉及的源码、测试、配置视为一个写入事务：先连续完成全部相关文件，再 run_tests（或针对性 run_command），最后 get_diagnostics；失败则修复再测。',
            '无 Claude CLI 时本 Host 环即为完整开发路径；禁止假装已改盘。',
          ].join('')
  const system = buildHostSystemPrompt({
    mode,
    gitAvailable,
    investigation,
    readOnlyPlan,
    mcpRuntime,
    systemConstraint,
    modeWriteFallback,
  })

  const appendix = String(opts.contextAppendix || '').trim()
  const resumingPendingWork = resumablePlan
  const repositoryMap = resumingPendingWork
    ? ''
    : buildRepositoryMap(root, {
        maxChars: Math.min(6_000, Math.max(2_400, Math.floor(effectiveContextLength * 4 * 0.12))),
      })
  const userLineCharCap = Math.min(20_000, Math.max(4_000, Math.floor(effectiveContextLength * 4 * 0.18)))
  const appendixCharCap = Math.min(6_000, Math.max(1_500, Math.floor(effectiveContextLength * 4 * 0.1)))
  const priorTotalCharCap = Math.min(48_000, Math.max(4_000, Math.floor(effectiveContextLength * 4 * 0.22)))
  const resumeVerification = resumablePlan
    ? (opts.resumeState?.verification?.tool
      ? opts.resumeState.verification
      : opts.resumeState?.previousVerification)
    : null
  const priorToolTrace = resumingPendingWork && Array.isArray(opts.resumeState?.toolTrace) ? opts.resumeState.toolTrace : []
  const priorFileEvidence = priorToolTrace.flatMap((entry) => [...(entry.discoveryPaths || []), ...(entry.suggestedPaths || [])])
  const missingResumePaths = [...new Set(priorToolTrace
    .filter((entry) => entry.tool === 'read_file' && entry.ok === false &&
      (entry.errorCode === 'file-not-found' || entry.output === 'not found'))
    .map((entry) => entry.path).filter(Boolean))].filter((rel) => {
    const absolute = resolveSafeHostPath(root, rel)
    return absolute && !fs.existsSync(absolute)
  })
  const resumeVerificationLabel = resumeVerification?.status === 'passed' ? '通过'
    : resumeVerification?.status === 'failed' ? '未通过'
      : resumeVerification?.status === 'unavailable' ? '不可用' : ''
  // 落盘事实有两个来源：检查点回滚快照 + 账本里已确认应用的路径（重启后检查点可能已清理）。
  const resumeAppliedPaths = [...new Set([
    ...writtenPaths,
    ...(resumablePlan ? [...taskProgress.confirmedAppliedPaths] : []),
  ])]
  const userContent = [
    String(opts.userLine || '').slice(0, userLineCharCap),
    repositoryMap ? `\n\n${repositoryMap}` : '',
    appendix ? `\n\n${appendix.slice(0, appendixCharCap)}` : '',
    ctx.boundPlan
      ? `\n\n【用户已确认的实施方案】按原步骤顺序及验收条件落实。根据真实工具证据更新状态。\n${JSON.stringify(ctx.boundPlan)}`
      : '',
    ctx.todos.length
      ? `\n\n【已保存任务计划】继续原计划，保留编号、标题和已完成项。\n${JSON.stringify(ctx.todos)}`
      : '',
    rollbackSnapshots.size
      ? `\n\n【已确认的续作检查点】这些路径的磁盘内容与上次写入一致：${[...rollbackSnapshots.keys()].slice(0, 12).join('、')}。`
      : '',
    missingResumePaths.length ? `\n\n【已核对但仍不存在的路径】${missingResumePaths.slice(0, 12).map((rel) => {
      const related = confirmedReadAlternatives(root, rel, [...rollbackSnapshots.keys(), ...priorFileEvidence])
      return related.length ? `${rel}（现存同名文件：${related.join('、')}）` : rel
    }).join('；')}。除非有文件创建的新证据，不必重查这些路径。` : '',
    // 续跑交接：上一轮已经落盘/验证过的事实必须直接交给模型，
    // 否则本地模型会从头重读已完成的文件，把轮次耗尽在已经做完的步骤上。
    resumingPendingWork
      ? [
          '\n\n【续作状态】',
          ctx.todos.length ? `任务账本：${taskProgress.summary(ctx.todos)}。` : '',
          resumeAppliedPaths.length
            ? `上次已写入并保留在工作区：${resumeAppliedPaths.slice(0, 10).join('、')}。不要重写这些文件；如需再改，先读取当前内容再精确修改。`
            : '',
          resumeVerificationLabel
            ? `上次运行最近验证：${resumeVerification.tool || '验证'} ${resumeVerificationLabel}${
              resumeVerification.command ? `（${String(resumeVerification.command).slice(0, 120)}）` : ''
            }。`
            : '',
          '已完成项不要重做。当前项如果改动已在磁盘上并且已有通过验证的证据，直接 todo_write 标为 completed，再开始下一项；只读取当前项真正需要的文件，不要整文件反复重读。',
        ].filter(Boolean).join('\n')
      : '',
  ].join('')

  /** @type {any[]} */
  const messages = [
    { role: 'system', content: system },
    ...slimPriorMessagesForApi(
      opts.priorMessages || [],
      {
        ...resolvePriorBudget({
        forceDirectChat: Boolean(opts.forceDirectChat),
        allowTools: true,
        contextLevel: opts.contextLevel,
        }),
        totalCharCap: priorTotalCharCap,
      },
    ),
    { role: 'user', content: userContent },
  ]
  const currentTaskMessage = messages[messages.length - 1]
  const prepareLocalTimeoutRetry = () => {
    const taskIndex = messages.indexOf(currentTaskMessage)
    // 只移除当前任务之前的旧对话；保留当前 user、原生 tool_calls 与 tool_result。
    if (taskIndex > 1) messages.splice(1, taskIndex - 1)
    clearStaleToolResults(messages, { keepRecent: 6 })
  }

  let maxTurns = plannedTurnLimit(
    Math.min(MAX_TURNS, Math.max(1, Number(opts.maxTurns) || MAX_TURNS)), ctx.todos.length,
  )
  let finalText = ''
  const toolTrace = priorToolTrace.map((entry) => ({ ...entry, previousAttempt: true }))
  // 每轮“为什么算/不算进展”的紧凑记录：失败记录里没有模型原文，
  // 只靠 toolTrace 无法区分「重读被当成恢复」还是「新证据重置了空转」。
  const progressTrace = []
  const previousVerification = resumablePlan ? resumeVerification : null
  const saveProgress = (phase) => opts.onProgress?.({
    phase,
    planId: ctx.boundPlan?.id,
    proposal: ctx.proposal,
    todos: ctx.todos,
    writtenPaths: mode === 'agent' ? [...writtenPaths] : [],
    checkpointId: ctx.checkpointId,
    writeRevision: ctx.writeRevision,
    verification: ctx.ranVerify ? ctx.verification : { status: hasAppliedObjective() ? 'pending' : 'not-run' },
    pendingMcpInvocation: ctx.pendingMcpInvocation || null,
    taskProgress: ctx.taskProgress.snapshot({
      writeRevision: ctx.writeRevision,
      confirmedAppliedPaths,
      todos: ctx.todos,
    }),
    ...(previousVerification?.tool ? { previousVerification } : {}),
    toolTrace: toolTrace.slice(-40).map(({ tool, detail, path, ok, output, exitCode, callId, errorCode, suggestedPaths, discoveryPaths }) =>
      ({ tool, detail, path, ok, output: output?.slice(0, 2_000), exitCode, callId, errorCode, suggestedPaths, discoveryPaths })),
    progressTrace: progressTrace.slice(-30),
  })
  ctx.pendingMcpInvocation = null
  ctx.beforeMcpDispatch = (invocation) => {
    ctx.pendingMcpInvocation = invocation
    saveProgress('running-tool')
  }
  let turnCount = 0
  let selectedProtocol = 'none'
  let usedModel = backend.model
  let usedBackend = backend.kind
  let lastError = ''
  /** @type {string[]} */
  const backendsTried = [describeBackend(backend)]
  let verifyRepairCount = 0
  let verifyNudgeCount = 0
  let toolNudgeCount = 0
  let nativeToolProtocolNudgeCount = 0
  let editNudgeUsed = false
  let summaryNudgeUsed = false
  let forcePlainAnswerNext = false
  let investigationReportNext = false
  const investigationEvidence = new Set()
  let investigationStall = 0
  let relatedFilesNudgeCount = 0
  let taskObligationNudgeCount = 0
  let taskObligationCheckpoint = ''
  let buildSummaryNudgeCount = 0
  let deferredContinueCount = 0
  let deferredContinueCheckpoint = ''
  // 模型只“说明”要读某段内容却不发起工具调用时，Host 按自述的路径/行号代读一次；
  // 按 (路径, 区间) 去重，并在任务真实进展（写入/待办变化）后重新给预算。
  let narrationAssistCount = 0
  const narrationAssistKeys = new Set()
  let compactCount = 0
  /** 「prompt 占满窗口、输出被截断」的恢复次数；与普通空转分开计。 */
  let contextStarvedRecoveries = 0
  /** 每轮的真实用量，写进失败遥测，便于事后定位是哪一轮被挤空。 */
  const roundStats = []
  // 工具结果保留窗口随模型真实上下文缩放：
  // - 本地小窗口只保留最近 4 条（每条 ≤8000 字符），为输出留出空间；
  // - 大窗口模型（云端 128k 等）保留更多，否则旧证据每轮都被清空，
  //   模型只能反复 read_file 同一个文件，把轮次耗在恢复上下文上（日志实证：
  //   cloud:deepseek 40 轮里 main.py 读了 21 次，最终撞轮次上限）。
  // 被清空的旧结果由「重读=恢复上下文」记账（见 task-progress.mjs），不会被误判空转。
  const toolResultKeepRecent = toolResultKeepForContext(modelContextLength, backend.kind)
  let toolFailCount = 0
  let retryCount = 0
  let localTimeoutRecoveryCount = 0
  // 续跑时账本里已有的证据同样算“已经知道”：重新读回是恢复上下文（账本按待办限额给恢复窗口），
  // 而不是新的推进。否则本地模型每轮读同一段都会重置空转预算，把轮次耗在已完成的步骤上。
  const prewriteEvidence = new Set(resumablePlan ? taskProgress.allEvidenceKeys() : [])
  const readEvidenceCoverage = new Map()
  let prewriteProgressPending = false
  let checkpointProgressPending = false
  /** 验证已通过但待办未收尾时只给一次收尾回合，避免在只读探索里耗尽轮次后误报失败。 */
  let verificationCloseoutNudged = false
  let repeatedEvidenceNotice = false
  let pathDiscoveryNudgeCount = 0
  let pathRedirectNudgeCount = 0
  let todoMutationNudgeCount = 0
  let todoMutationNudgeTodoId = ''
  /** 收口证据摘要每个待办给一次：既避免静默失败，也避免无限续跑。 */
  let evidenceDigestNudgeCount = 0
  let evidenceDigestTodoId = ''
  let exploreOnlyStreak = 0
  let readonlyExploreStreak = 0
  let readonlyAnswerNudgeUsed = false
  const observedWrites = new Set([...ctx.rollbackSnapshots].map(([rel, snapshot]) =>
    JSON.stringify([rel, snapshot.lastWrittenFingerprint])))
  const observedCompletedTodos = new Set(ctx.todos.filter((item) => item.status === 'completed').map((item) => item.id))
  let promptTokenTotal = 0
  let completionTokenTotal = 0
  let lastContextUsage = null
  const tokenLimit = Math.max(0, Math.floor(Number(settings.agentTurnTokenLimit) || 0))
  const costLimitUsd = Math.max(0, Number(settings.agentTurnCostLimitUsd) || 0)
  const usageSnapshot = () => ({
    prompt_tokens: promptTokenTotal,
    completion_tokens: completionTokenTotal,
    total_tokens: promptTokenTotal + completionTokenTotal,
    scope: 'turn',
    ...(lastContextUsage ? { context: lastContextUsage } : {}),
    costUsd: isCloudBackend(usedBackend)
      ? estimateUsageCostUsd(
          { prompt_tokens: promptTokenTotal, completion_tokens: completionTokenTotal },
          usedModel,
          settings.tokenPricing || {},
        )
      : 0,
  })
  /** 首轮由主模型自行决定是否用工具；仅确定的未完成写任务要求强制继续。 */
  let forceToolsNext = requireAppliedWrite || resumingPendingWork
  let telemetryWritten = false
  const recordTelemetry = (outcome, error = '', reason = '') => {
    if (telemetryWritten) return
    telemetryWritten = true
    const lowerError = String(error || '').toLowerCase()
    const errorType = reason || (!error ? undefined
      : /timeout|timed out|超时/.test(lowerError) ? 'timeout'
        : /abort|cancel|stop/.test(lowerError) ? 'cancelled'
          : /http\s*(429|5\d\d)|rate.?limit/.test(lowerError) ? 'upstream-retryable'
            : /tool|function|schema|argument/.test(lowerError) ? 'tool-protocol'
              : 'request-failed')
    try {
      projectLogs.appendLogEntry({
        source: 'event',
        level: outcome === 'success' ? 'INFO' : outcome === 'aborted' ? 'WARN' : 'ERROR',
        message: `agent-turn ${outcome}`,
        meta: {
          model: usedModel,
          backend: usedBackend,
          durationMs: Date.now() - runStartedAt,
          contextLength: modelContextLength || null,
          ctx_window: modelContextLength || null,
          prompt_tok: promptTokenTotal || null,
          context_prompt_tok: lastContextUsage?.promptTokens ?? null,
          cost_usd: usageSnapshot().costUsd,
          eval_ms: Date.now() - runStartedAt,
          turns: turnCount,
          toolProtocol: selectedProtocol,
          protocol: selectedProtocol,
          toolCalls: toolTrace.length,
          tool_fail: toolFailCount,
          compact: compactCount,
          retry: retryCount,
          ollama_ver: ollamaVersion,
          model_digest: modelDigest || contentFingerprint(`${usedBackend}:${usedModel}`).slice(0, 16),
          mcp_calls: toolTrace.filter((item) => String(item.tool || '').startsWith('mcp__')).length,
          tools: [...new Set(toolTrace.map((x) => x.tool).filter(Boolean))],
          toolFailures: toolTrace
            .filter((item) => item?.ok === false)
            .slice(-8)
            .map((item) => ({
              tool: item.tool,
              ...(item.path ? { path: item.path } : {}),
              ...(item.detail ? { detail: String(item.detail).slice(0, 240) } : {}),
              error: String(item.output || '').slice(0, 500),
            })),
          writtenFiles: writtenPaths.size,
          verified: Boolean(ctx.verificationPassed),
          // 逐轮用量：区分「输出被窗口挤空」与「模型只说不做」。
          rounds: roundStats.slice(-40).map((item) => ({
            turn: item.turn,
            p: item.prompt,
            c: item.completion,
            text: item.contentChars,
            think: item.reasoningChars,
            tools: item.tools,
          })),
          ...(cancelState.cancelSource ? { cancelSource: cancelState.cancelSource } : {}),
          ...(errorType ? { errorType } : {}),
        },
      })
    } catch {
      // Telemetry must never fail or alter the active coding turn.
    }
  }

  const failHost = async (error, extra = {}) => {
    const retained = mode === 'agent' ? [...writtenPaths] : []
    const checkpointId = ctx.checkpointId
    if (retained.length) error += ` 已保留 ${retained.length} 个已写文件，可审阅或撤销。`
    if (extra.errorType === 'verification-failed' && ctx.verification?.outputLog) {
      error += ` 验证日志 ${ctx.verification.outputLog}`
    }
    const failure = classifyFailure({
      errorType: extra.errorType,
      message: error,
      aborted: extra.aborted === true,
      retryable: extra.retryable,
    })
    recordTelemetry(extra.aborted ? 'aborted' : 'failed', error, extra.errorType)
    if (requestId) activeHost.delete(requestId)
    await closeMcpRuntime()
    return {
      ok: false,
      content: agentResultMarkdown(stripWorkspaceWriteFencesForDisplay(finalText)),
      error: `${error}（已试：${backendsTried.join(' → ')}）`,
      deferredWrites: [],
      writtenPaths: retained,
      filePatches: [...filePatches],
      checkpointId,
      verified: false,
      toolTrace,
      progressTrace: progressTrace.slice(-30),
      turns: turnCount,
      mode,
      model: usedModel,
      backend: usedBackend,
      todos: [...ctx.todos],
      alreadyAppliedPaths: [...confirmedAppliedPaths],
      taskProgress: ctx.taskProgress.snapshot({
        writeRevision: ctx.writeRevision,
        confirmedAppliedPaths,
        todos: ctx.todos,
      }),
      failure: failureSummary(failure),
      errorLayer: failure.layer,
      usage: usageSnapshot(),
      ...extra,
    }
  }

  const hasRequiredMcpEvidence = () => {
    if (!mcpScope.explicit) return true
    const used = new Set(toolTrace.filter((item) => item.ok).map((item) => mcpRuntime?.serverFor(item.tool)).filter(Boolean))
    return mcpScope.named.length ? mcpScope.named.every((id) => used.has(id)) : used.size > 0
  }

  const recentToolFailureEvidence = () => {
    const failures = toolTrace.filter((item) => item?.ok === false).slice(-6)
    if (!failures.length) return ''
    return failures
      .map((item) => {
        const target = item.path || item.detail
        const reason = String(item.output || '未返回错误详情').replace(/\s+/g, ' ').slice(0, 500)
        return `${item.tool}${target ? ` (${String(target).slice(0, 180)})` : ''}: ${reason}`
      })
      .join('；')
  }

  /** 模型结束连续写入后，Host 对整个回合事务做一次确定性验证。 */
  const verifyWriteTransaction = async ({ reportForRepair = true } = {}) => {
    // 同一写入版本下验证环境已不可用：跳过重复自动跑测；有新写入后再试。
    if (
      ctx.verification?.status === 'unavailable' &&
      ctx.ranVerify &&
      Number(ctx.verificationUnavailableAtRevision || -1) === Number(ctx.writeRevision || 0)
    ) {
      const output = String(ctx.lastVerificationOutput || '验证环境仍不可用').slice(0, 8000)
      if (reportForRepair) {
        messages.push({
          role: 'user',
          content: `【未验证】${output}\n验证环境不可用，不要重复 run_tests；请继续完成未完成待办的代码修改并更新 status。`,
        })
      }
      return {
        ok: false,
        errorCode: 'verification-unavailable',
        error: output,
        reusedVerification: true,
      }
    }
    const failedCommand = ctx.lastFailedVerificationCommand
    const verificationTool = failedCommand?.command ? 'run_command' : 'run_tests'
    const verificationArgs = failedCommand?.command ? failedCommand : {}
    const label = agentTraceToolLabel(verificationTool)
    const callId = `verification:${turnCount}`
    emit(`\n⋯ ${label} · transaction…\n`)
    emitTool({ type: 'tool', callId, tool: verificationTool, name: label, arg: failedCommand?.command || '检查工作区改动', status: 'running' })
    saveProgress('verifying')
    const result = await runTool(verificationTool, verificationArgs, ctx)
    const failed = result?.ok === false
    if (failed) toolFailCount += 1
    const output = String(result?.output || result?.error || '').slice(-8000)
    emitTool({
      type: 'tool',
      callId,
      name: label,
      tool: verificationTool,
      arg: result?.command || failedCommand?.command || '检查工作区改动',
      status: failed ? 'fail' : 'ok',
      ...(output ? { output } : {}),
    })
    toolTrace.push({
      tool: verificationTool,
      callId,
      detail: result?.command || failedCommand?.command || '检查工作区改动',
      transaction: true,
      paths: [...writtenPaths],
      ok: !failed,
      output,
      exitCode: result?.exitCode,
      ...(result?.errorCode ? { errorCode: result.errorCode } : {}),
    })
    saveProgress('verifying')
    if (result?.errorCode === 'verification-unavailable') {
      ctx.verificationUnavailableAtRevision = Number(ctx.writeRevision || 0)
    }
    if (!reportForRepair) return result
    if (result?.errorCode === 'verification-unavailable') {
      messages.push({ role: 'user', content:
        `【未验证】${output}\n仅当项目现有配置或用户已提供实际可用的验证命令时才运行。否则报告未验证。没有新证据时不要重复 run_tests。` })
      return result
    }
    const failureContexts = []
    if (failed && output) {
      const queuedPaths = verificationFailureWorkspacePaths(output, root, 5)
      const seenPaths = new Set()
      while (queuedPaths.length && seenPaths.size < 8) {
        const rel = queuedPaths.shift()
        if (!rel || seenPaths.has(rel)) continue
        seenPaths.add(rel)
        const read = await runTool('read_file', { path: rel, limit: 240 }, ctx)
        const readOk = read?.ok !== false
        emitTool({
          type: 'tool',
          name: agentTraceToolLabel('read_file'),
          arg: 'failure-context',
          path: rel,
          status: readOk ? 'ok' : 'fail',
        })
        toolTrace.push({
          tool: 'read_file',
          detail: 'auto-failure-context',
          path: rel,
          args: { path: rel },
          ok: readOk,
          output: readOk ? undefined : String(read?.error || '').slice(0, 2000),
          exitCode: readOk ? 0 : 1,
        })
        if (readOk && read?.content) {
          const content = String(read.content)
          failureContexts.push(`失败涉及文件 ${rel}（已自动只读）：\n${content.slice(0, 5000)}`)
          const gutterless = content
            .split(/\r?\n/)
            .map((line) => line.replace(/^\s*\d+\s*[|│]\s?/, ''))
            .join('\n')
          const importSpecs = []
          const importRe = /(?:from\s+|import\s*\()\s*['"](\.{1,2}\/[^'"]+)['"]/g
          const requireRe = /require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g
          for (const matcher of [importRe, requireRe]) {
            for (let match = matcher.exec(gutterless); match; match = matcher.exec(gutterless)) {
              importSpecs.push(match[1])
            }
          }
          for (const spec of importSpecs) {
            const imported = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec))
            const candidates = path.posix.extname(imported)
              ? [imported]
              : [`${imported}.js`, `${imported}.ts`, path.posix.join(imported, 'index.js')]
            for (const candidate of candidates) {
              const abs = resolveSafeHostPath(root, candidate)
              if (abs && fs.existsSync(abs) && fs.statSync(abs).isFile() && !seenPaths.has(candidate)) {
                queuedPaths.push(candidate)
                break
              }
            }
          }
        }
      }
    }
    messages.push({
      role: 'user',
      content: failed
        ? [
            '【系统·事务验证失败】本回合相关文件已全部写入，但统一验证失败。',
            `真实失败输出：\n${output.slice(-5000)}`,
            ...failureContexts,
            '立即修复上述现有文件，再 run_tests。同一个短文件若有多处关联问题，优先用一次 write_file 整体修正，不要每轮只改一行；不要只解释错误。',
          ].filter(Boolean).join('\n\n')
        : `【系统·事务验证通过】本回合 ${appliedObjectivePaths().length} 个相关文件已统一验证通过。${output ? `\n${output.slice(-2000)}` : ''}`,
    })
    return result
  }

  /**
   * 如果模型已把某标识符从一个命中文件中移除，但同次 code_search 的其他落点仍保留该标识符，
   * 则事务还未完整。只返回真实检索命中，不猜测新的修改目标。
   */
  const unresolvedIdentifierReferences = () => {
    const unresolved = new Map()
    for (const [identifier, paths] of ctx.identifierSearches) {
      const renameStarted = [...rollbackSnapshots.entries()].some(([rel, snapshot]) => {
        if (!writtenPaths.has(rel)) return false
        const abs = resolveSafeHostPath(root, rel)
        if (!abs || !fs.existsSync(abs)) return false
        return String(snapshot?.before || '').includes(identifier) &&
          !fs.readFileSync(abs, 'utf8').includes(identifier)
      })
      if (!renameStarted) continue
      const remaining = paths.filter((rel) => {
        const abs = resolveSafeHostPath(root, rel)
        return Boolean(abs && fs.existsSync(abs) && fs.statSync(abs).isFile() && fs.readFileSync(abs, 'utf8').includes(identifier))
      })
      if (remaining.length) unresolved.set(identifier, remaining)
    }
    return unresolved
  }

  /** 从用户明确要求中提取可确定验收的任务条件，防止模型“做了一点就收尾”。 */
  const pendingTaskObligation = () => {
    const line = String(opts.userLine || '')
    const normalizedWritten = [...writtenPaths].map((rel) => String(rel).replace(/^\.\//, ''))
    const unfinishedTodos = ctx.todos.filter((item) => item?.status !== 'completed')
    if (unfinishedTodos.length) {
      return {
        type: 'todo-incomplete',
        message: `任务计划仍有 ${unfinishedTodos.length} 项未完成：${unfinishedTodos.map((item) => item.title).join('；')}。继续执行当前项，并在完成后用 todo_write 更新状态。`,
        contextPaths: [],
      }
    }
    const dependencyObligation = dependencyTaskObligation({
      userLine: line,
      root,
      toolTrace,
    })
    if (dependencyObligation) return dependencyObligation
    const explicitCommandMatch = line.match(
      /(?:先|再|最后)?\s*运行\s+((?:node|npm|pnpm|yarn|bun|pytest|python)\b[^\uff0c。；\n]*)/i,
    )
    if (explicitCommandMatch) {
      const expectedCommand = explicitCommandMatch[1].trim()
        .replace(/\s+(?:来|以)?(?:验证|核验|验收|检查)(?:一下)?(?:结果|改动|修改|成功)?$/u, '')
      const commandWasRun = toolTrace.some((item) =>
        item?.ok === true &&
        (item.tool === 'run_command' || item.tool === 'run_tests') &&
        [item.detail, item.args?.command].some((command) => String(command || '').trim() === expectedCommand),
      )
      if (!commandWasRun) {
        return {
          type: 'explicit-command',
          message: `用户明确要求先运行 \`${expectedCommand}\`，但工具轨迹中尚无该命令证据。立即用 run_command 执行该原命令；如果失败，根据真实输出修复后重跑。`,
          contextPaths: [],
        }
      }
    }
    const asksForNewTest = /(?:增加|新增|添加|补(?:充)?).{0,12}测试|add.{0,12}test/i.test(line)
    const wroteTest = normalizedWritten.some((rel) =>
      /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|\.(?:test|spec)\.[^/]+$/i.test(rel),
    )
    if (asksForNewTest && !wroteTest) {
      return {
        type: 'test-file',
        message: '用户明确要求新增测试，但本事务尚未创建或修改任何 *.test.* / *.spec.* / test 目录文件。不要把测试代码覆盖到源文件；立即创建符合现有测试器的测试文件。',
        contextPaths: [],
      }
    }

    const moveMatch = line.match(
      /(?:将|把)\s*[`'"]?([A-Za-z0-9_@./-]+\.[A-Za-z0-9]+)[`'"]?.{0,20}?(?:移到|移动到|迁移到)\s*[`'"]?([A-Za-z0-9_@./-]+\.[A-Za-z0-9]+)[`'"]?/i,
    )
    if (moveMatch) {
      const from = moveMatch[1].replace(/^\.\//, '')
      const to = moveMatch[2].replace(/^\.\//, '')
      const fromAbs = resolveSafeHostPath(root, from)
      const toAbs = resolveSafeHostPath(root, to)
      const oldReference = from.split('/').slice(-2).join('/')
      const searchedPaths = [...new Set([...ctx.codeSearches.values()].flat())]
      const remainingReferences = searchedPaths.filter((rel) => {
        const abs = resolveSafeHostPath(root, rel)
        return Boolean(abs && fs.existsSync(abs) && fs.statSync(abs).isFile() && fs.readFileSync(abs, 'utf8').includes(oldReference))
      })
      if (
        !toAbs || !fs.existsSync(toAbs) ||
        (fromAbs && fs.existsSync(fromAbs)) ||
        remainingReferences.length
      ) {
        return {
          type: 'move-file',
          message: `迁移任务尚未闭合：必须用 move_file 将 ${from} 移到 ${to}，并清除所有对 ${oldReference} 的旧引用。`,
          contextPaths: [...new Set([from, ...remainingReferences])],
        }
      }
    }

    const asksForBuild = /(?:运行|执行|检查).{0,20}(?:build|构建)|(?:build|构建).{0,20}(?:脚本|命令)/i.test(line)
    const ranBuild = toolTrace.some((item) =>
      item?.ok !== false &&
      (item?.tool === 'run_command' || item?.tool === 'run_tests') &&
      /build/i.test(String(item?.detail || item?.args?.command || '')),
    )
    if (asksForBuild && !ranBuild) {
      return {
        type: 'run-build',
        message: '用户要求运行现有 build 脚本，但尚无成功的构建命令证据。立即 read_file 读取 package.json，然后用 run_command 运行其 build 脚本，成功后检查产物并在最终答复中说明路径。',
        contextPaths: fs.existsSync(path.join(root, 'package.json')) ? ['package.json'] : [],
      }
    }
    return null
  }

  const searchEvidenceText = () => {
    const rows = []
    for (const [query, result] of ctx.codeSearchResults) {
      // 只用本轮已记录的检索结果：再次同步调用 ripgrep 既浪费又可能阻塞事件循环。
      const hits = result?.ripgrep || []
      for (const hit of hits) {
        rows.push(`${hit.relPath}:${hit.line}: ${hit.text}`)
        if (rows.length >= 12) break
      }
      if (!hits.length) {
        for (const hit of result?.semantic || []) {
          const rel = String(hit?.relPath || hit?.path || hit?.file || '')
          const snippet = String(hit?.text || hit?.content || hit?.snippet || '')
          if (rel || snippet) rows.push(`${rel}${hit?.line ? `:${hit.line}` : ''}: ${snippet}`)
          if (rows.length >= 12) break
        }
      }
      if (rows.length >= 12) break
      const files = codeSearchResultPaths(result).slice(0, 8)
      if (!rows.length && files.length) rows.push(`${query}: ${result.graph?.preview?.slice(0, 1000) || files.join('、')}`)
    }
    try {
      const packagePath = path.join(root, 'package.json')
      if (fs.existsSync(packagePath)) {
        const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'))
        const buildScript = String(pkg?.scripts?.build || '')
        const scriptMatch = buildScript.match(/(?:^|\s)node\s+([^\s;&|]+)/)
        const rel = String(scriptMatch?.[1] || '').replace(/^['"]|['"]$/g, '').replace(/^\.\//, '')
        const abs = rel ? resolveSafeHostPath(root, rel) : null
        if (abs && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/)
          lines.forEach((line, index) => {
            if (/(?:dist|build|out)[/\\]|writeFile|mkdir/i.test(line)) {
              rows.push(`${rel}:${index + 1}: ${line.trim()}`)
            }
          })
        }
      }
    } catch {
      // 证据补充不影响主执行环。
    }
    return rows.join('\n')
  }

  const deterministicSearchAnswer = () => {
    const evidence = searchEvidenceText()
    return evidence ? `根据工作区实际检索结果：\n${evidence}` : ''
  }

  /**
   * 从模型自述里解析出“要读哪个文件、哪段行号”，并排除本轮已经返回过的区间。
   * 只在有具体读取意图时返回目标，否则返回 null。
   */
  const resolveNarratedRead = (text) => {
    const raw = String(text || '')
    const readVerb =
      /(?:查看|读取|阅读|看看|看一下|打开|检查|定位|read|open|inspect|view|scroll)/i.test(raw)
    // 「继续向下/接下来往后看」这类没有读取动词的续读说明同样应代读，
    // 否则本地模型会连续多轮只说方向而不发工具调用。
    const continuationCue =
      /(?:继续|接着|向下|往下|向上|往上|后面|之后|后续|开头|前面|更早|next|below|above|earlier|later|continue)/i.test(raw)
    if (!readVerb && !continuationCue) return null
    let rel = ''
    for (const cand of String(text).match(/[A-Za-z0-9_@./-]+\.[A-Za-z0-9]{1,8}\b/g) || []) {
      const cleaned = cand.replace(/^\.\//, '').replace(/[,，。]+$/, '')
      if (!isExistingHostFile(root, cleaned)) continue
      rel = cleaned
      break
    }
    if (!rel) {
      const reads = [...readPaths]
      rel = reads[reads.length - 1] || ''
    }
    if (!rel) return null
    const normalRel = path.posix.normalize(rel)
    const windows = ctx.readWindows?.get(normalRel) || []
    const covered = (start, end) =>
      windows.some(([ws, we]) => ws <= start && we >= end)

    const ranges = []
    // 兼容「35 行到 340 行」「第35-340行」「从35行至340行」「lines 35-340」等常见写法。
    const rangeRe = /(?:第\s*)?(\d{1,6})\s*行?\s*(?:到|至|~|—|–|-)\s*(?:第\s*)?(\d{1,6})\s*行|lines?\s*(\d{1,6})\s*[-–—~]+\s*(\d{1,6})/gi
    let m
    while ((m = rangeRe.exec(raw))) {
      const a = Number(m[1] || m[3]) || 0
      const b = Number(m[2] || m[4]) || 0
      // 只接受升序区间：避免把 2026-11 这类日期/编号误当行范围。
      if (a < 1 || b < a) continue
      ranges.push({ start: a, end: b })
    }
    let target = ranges.find(({ start, end }) => !covered(start, end))
    if (!target && ranges.length && windows.length) {
      // 自述的区间已经读过：按“向上/向下”方向补一段相邻的未读区间。
      const earliest = Math.min(...windows.map(([ws]) => ws))
      const latest = Math.max(...windows.map(([, we]) => we))
      const lineCount = Number(ctx.readCoverage?.get(normalRel)?.lineCount) || 0
      if (/(?:向上|往上|前面|之前|更早|开头|开头部分|up|above|earlier)/i.test(raw)) {
        const end = earliest - 1
        if (end >= 1) target = { start: Math.max(1, end - 399), end }
      } else if (/(?:向下|往下|后面|之后|后续|继续|接着|down|below|later|next)/i.test(raw)) {
        const start = latest + 1
        if (!lineCount || start <= lineCount) target = { start, end: latest + 400 }
      }
    }
    // 没有具体行号、只有方向/续读说明：读取上次窗口之后（或之前）的相邻未读区间。
    if (!target && !ranges.length && continuationCue && windows.length) {
      const earliest = Math.min(...windows.map(([ws]) => ws))
      const latest = Math.max(...windows.map(([, we]) => we))
      const lineCount = Number(ctx.readCoverage?.get(normalRel)?.lineCount) || 0
      if (/(?:向上|往上|前面|之前|更早|开头|up|above|earlier)/i.test(raw)) {
        const end = earliest - 1
        if (end >= 1) target = { start: Math.max(1, end - 399), end }
      } else {
        const start = latest + 1
        if ((!lineCount || start <= lineCount) && start > 1) target = { start, end: latest + 400 }
      }
    }
    if (!target || covered(target.start, target.end)) return null
    return {
      path: normalRel,
      offset: target.start - 1,
      limit: Math.min(400, target.end - target.start + 1),
    }
  }

  /**
   * 代执行模型自述的 read_file：把真实文件内容推回对话，避免“连续多轮只描述下一步”。
   * 代读结果同样进入 toolTrace，仍受路径边界与关键字去重约束。
   */
  const completeNarratedRead = async (narration, options = {}) => {
    const text = String(narration || '').trim()
    if (!text || narrationAssistCount >= 3) return null
    const target = resolveNarratedRead(text)
    if (!target) return null
    const key = `${path.posix.normalize(target.path)}:${target.offset}:${target.limit}`
    if (narrationAssistKeys.has(key)) return null
    narrationAssistKeys.add(key)
    const read = await runTool('read_file', target, ctx)
    const ok = read?.ok !== false
    toolTrace.push({
      tool: 'read_file',
      detail: 'auto-narration-read',
      path: target.path,
      args: { ...target },
      ok,
      output: ok ? undefined : String(read?.error || '').slice(0, 2000),
      exitCode: ok ? 0 : 1,
    })
    if (!ok) return null
    narrationAssistCount += 1
    emit(`\n⋯ 已按模型说明代为读取 ${target.path}（offset=${target.offset}, limit=${target.limit}）…\n`)
    const returned = String(read.content || '')
    const lineCount = returned ? returned.split('\n').length : 0
    return {
      narration: text.slice(0, 1200),
      // thinking 里的读取意图不写回 assistant 正文，避免把推理当模型答复。
      visible: options.visible !== false,
      feedback: [
        `【系统·已代执行 read_file】按你上一条说明读取了 ${target.path}，实际返回第 ${read.offset + 1}-${read.offset + lineCount} 行：`,
        returned.slice(0, Math.min(ctx.readMaxChars, 8_000)),
        read.truncated
          ? `该文件仍有未返回内容；需要继续时立即调用 read_file，参数：${JSON.stringify(read.nextReadArgs || { path: target.path, offset: read.nextOffset })}。`
          : '',
        '现在必须直接执行下一步工具调用（修改/写入/验证或更新待办），不要只描述计划，也不要重复读取同一区间。',
      ].filter(Boolean).join('\n\n'),
    }
  }

  /**
   * 续跑提醒里回填模型自述时要截断，并避免同一段说明被反复追加把上下文顶满。
   */
  const pushNarrationOnce = (content) => {
    const clipped = String(content || '').trim().slice(0, 1500)
    if (!clipped) return
    const last = [...messages].reverse().find((item) => item?.role === 'assistant')
    if (last && String(last.content || '').trim() === clipped) return
    messages.push({ role: 'assistant', content: clipped })
  }

  if (resumeConflicts.length) {
    saveProgress('applying')
    return failHost(`继续执行前发现文件已在任务之外发生变更：${resumeConflicts.join('、')}。请审阅这些变更。`, {
      errorType: 'workspace-conflict',
    })
  }
  saveProgress(mode === 'ask' ? 'assessing' : mode === 'agent' ? 'applying' : 'planning')
  const verifySavedChangesBeforePause = async () => {
    if (mode !== 'agent' || !hasAppliedObjective()) return null
    if (ctx.ranVerify && ctx.verification?.status !== 'unavailable') return null
    if (cancelState.cancelled) return failHost('aborted', { aborted: true, content: '（已中止）' })
    let externalChanges = changedAfterWrite()
    if (!externalChanges.length && !ctx.ranVerify) {
      await verifyWriteTransaction({ reportForRepair: false })
      if (cancelState.cancelled) return failHost('aborted', { aborted: true, content: '（已中止）' })
      externalChanges = changedAfterWrite()
    }
    if (externalChanges.length) {
      ctx.ranVerify = false
      ctx.verificationPassed = false
      saveProgress('verifying')
      return failHost(`核对检查点时发现文件已在本轮写入之外发生变更：${externalChanges.join('、')}。`, {
        errorType: 'workspace-conflict',
      })
    }
    // Cursor：验证环境不可用不是暂停条件，仅保留状态供收尾说明。
    return null
  }

  let forceCompactOnce = Boolean(opts.forceCompact)
  for (let turn = 0; turn < maxTurns; turn++) {
    turnCount = turn + 1
    if (cancelState.cancelled) {
      return failHost('aborted', { aborted: true, content: '（已中止）' })
    }

    // 工具环里「当前任务之后」全是本轮的 tool_calls / tool 结果；
    // 用 protectedFrom 会把整轮执行挡在压缩之外，8k 窗口被旧读取结果占满后模型再无输出空间。
    // 改为只保护最近一段原文（从最近的 user 消息起），较早的工具结果进入结构化摘要。
    const compacted = compactMessagesIfNeeded(messages, {
      workspaceRoot: root,
      force: forceCompactOnce,
      contextLength: modelContextLength || undefined,
      isLocal: backend.kind === 'ollama',
      keepRecentMessages: 10,
      observedTokens: lastContextUsage ? lastContextUsage.promptTokens + lastContextUsage.completionTokens : undefined,
    })
    if (compacted.compacted) {
      compactCount += 1
      const arch = compacted.archivePath ? ` · 归档 ${compacted.archivePath}` : ''
      emit(
        `\n⋯ 上下文已压缩（${compacted.beforeChars}→${compacted.afterChars} 字符` +
          `${compacted.beforeTokens != null ? ` · ~${compacted.beforeTokens}→${compacted.afterTokens} tok` : ''}）${arch}…\n`,
      )
      forceCompactOnce = false
    }
    let verificationUnavailable = ctx.ranVerify && ctx.verification?.status === 'unavailable'
    const wantRequired = (forceToolsNext ||
      (mode === 'agent' && hasAppliedObjective() && !ctx.verificationPassed)) && !verificationUnavailable

    const turnTemperature =
      mode === 'agent' && ctx.ranVerify && !ctx.verificationPassed
        ? Math.min(1, 0.6 + verifyNudgeCount * 0.2)
        : 0.2
    const reportInvestigation = investigationReportNext
    const reportPlanTool = reportInvestigation && !ctx.proposal && ctx.readPaths.size > 0
      ? activeTools.find((tool) => tool.function.name === 'propose_plan')
      : null
    const usePlainAnswer = forcePlainAnswerNext || (reportInvestigation && !reportPlanTool)
    investigationReportNext = false
    const plainAnswerRound = usePlainAnswer
    let round
    try {
      round = await chatOnce(backend, messages, {
        requestId,
        toolChoice: usePlainAnswer ? 'auto' : wantRequired ? 'required' : 'auto',
        signal: requestController.signal,
        localContextLength: backend.kind === 'ollama' ? modelContextLength : null,
        disableTools: usePlainAnswer,
        tools: reportPlanTool ? [reportPlanTool] : activeTools,
        toolNames: reportPlanTool ? [reportPlanTool.function.name] : activeToolNames,
        temperature: turnTemperature,
        onRetry: () => { retryCount += 1 },
      })
    } catch (e) {
      if (cancelState.cancelled || requestController.signal.aborted) {
        return failHost('aborted', { aborted: true, content: '（已中止）' })
      }
      if (isModelTimeoutError(e)) {
        if (
          backend.kind === 'ollama' &&
          localTimeoutRecoveryCount < LOCAL_TIMEOUT_RECOVERY_MAX
        ) {
          localTimeoutRecoveryCount += 1
          retryCount += 1
          prepareLocalTimeoutRetry()
          emit(`\n⋯ 本地模型响应超时，保留当前任务与工具历史、移除旧对话后继续（${localTimeoutRecoveryCount}/${LOCAL_TIMEOUT_RECOVERY_MAX}）…\n`)
          turn -= 1
          continue
        }
        lastError = e instanceof Error ? e.message : String(e)
        const timingNote = formatModelTimings(e?.modelTimings)
        return failHost(
          `${timeoutStatusLabel()}：${lastError}${timingNote}。已保留当前 Todo、工具结果与文件状态，可用同一任务继续。`,
          {
            errorType: 'model-timeout', retryable: true, verified: false,
            modelTimings: e?.modelTimings || null,
          },
        )
      }
      lastError = e instanceof Error ? e.message : String(e)
      if (isCloudBackend(backend.kind)) {
        return failHost(`云端请求失败：${lastError}。为避免未告知地切换模型，本轮未自动改用本地模型；请确认后重试或手动切换。`)
      }
      return failHost(`Ollama 不可用：${lastError}`)
    }

    if (cancelState.cancelled || requestController.signal.aborted) {
      return failHost('aborted', { aborted: true, content: '（已中止）' })
    }

    forceToolsNext = false
    forcePlainAnswerNext = false

    if (!round.ok) {
      lastError = round.error || 'chat failed'
      if (isModelTimeoutError(lastError)) {
        if (
          backend.kind === 'ollama' &&
          localTimeoutRecoveryCount < LOCAL_TIMEOUT_RECOVERY_MAX
        ) {
          localTimeoutRecoveryCount += 1
          retryCount += 1
          prepareLocalTimeoutRetry()
          emit(`\n⋯ 本地模型响应超时，保留当前任务与工具历史、移除旧对话后继续（${localTimeoutRecoveryCount}/${LOCAL_TIMEOUT_RECOVERY_MAX}）…\n`)
          turn -= 1
          continue
        }
        const timingNote = formatModelTimings(round.modelTimings)
        return failHost(
          `${timeoutStatusLabel()}：${lastError}${timingNote}。已保留当前 Todo、工具结果与文件状态，可用同一任务继续。`,
          {
            errorType: 'model-timeout', retryable: true, verified: false,
            modelTimings: round.modelTimings || null,
          },
        )
      }
      const toolsUnsupported = Boolean(round.toolsUnsupported)
      if (isCloudBackend(backend.kind)) {
        return failHost(
          toolsUnsupported
            ? `${lastError}。当前云端模型不支持此工具任务；本轮不会静默切换到本地模型，请手动切换后重试。`
            : `云端请求失败：${lastError}。本轮不会静默切换到本地模型，请手动切换后重试。`,
        )
      }
      return failHost(
        `${lastError}。工具事务已停止；不会移除工具历史、禁用 tools、改用正文 JSON 或切换执行通道。`,
      )
    }

    let roundPromptTokens = 0
    let roundCompletionTokens = 0
    if (round?.usage) {
      roundPromptTokens = Math.max(0, Number(round.usage.prompt_tokens) || 0)
      roundCompletionTokens = Math.max(0, Number(round.usage.completion_tokens) || 0)
      promptTokenTotal += roundPromptTokens
      completionTokenTotal += roundCompletionTokens
      if (roundPromptTokens) {
        lastContextUsage = { promptTokens: roundPromptTokens, completionTokens: roundCompletionTokens, windowTokens: modelContextLength }
      }
    }
    // 只留最近几轮的真实用量：失败时能看到到底是「没输出」还是「只说明」。
    roundStats.push({
      turn: turn + 1,
      prompt: roundPromptTokens || null,
      completion: roundCompletionTokens || null,
      contentChars: String(round.thought || '').trim().length,
      reasoningChars: String(round.reasoning || '').trim().length,
      tools: Array.isArray(round.toolCalls) ? round.toolCalls.length : 0,
    })
    if (roundStats.length > 60) roundStats.splice(0, roundStats.length - 60)

    const currentUsage = usageSnapshot()
    const budget = evaluateTurnBudget({
      totalTokens: currentUsage.total_tokens,
      costUsd: currentUsage.costUsd,
      tokenLimit,
      costLimitUsd,
    })
    if (budget.exceeded) {
      return failHost(budget.message, { errorType: 'budget-limit' })
    }

    selectedProtocol = round.protocol || selectedProtocol
    usedModel = backend.model
    let calls = Array.isArray(round.toolCalls) ? [...round.toolCalls] : []
    // 已禁用 tools 的收口轮：忽略模型仍返回的 tool_calls，强制走自然语言答案路径。
    if (plainAnswerRound && calls.length) {
      emit('\n⋯ 已要求直接作答，忽略本轮 tool_calls…\n')
      calls = []
    }
    const thoughtRaw = round.thought
    // 只有 thinking、没有正文的轮次（本地模型常见）：用 thinking 解析读取意图，
    // 但不写回对话、不当作可见答复。
    const roundReasoning = String(round.reasoning || '').trim()
    const validReportPlanCall = reportPlanTool && calls.length === 1 &&
      calls[0].name === reportPlanTool.function.name
    if (reportInvestigation && !validReportPlanCall &&
        (calls.length || !String(thoughtRaw || '').trim() ||
          serializedNativeToolCallName(thoughtRaw, activeToolNames))) {
      return failHost('模型未基于已读取的证据给出评估报告。', {
        truncated: true, content: finalText, errorType: 'analysis-incomplete',
      })
    }
    const thought = thoughtRaw ? stripLargeCodeFences(thoughtRaw) : ''
    const serializedToolName = calls.length
      ? ''
      : serializedNativeToolCallName(thoughtRaw || thought, activeToolNames)
    if (thought && !serializedToolName) {
      finalText = thought
      // 长过程进 thinking 折叠；短句才直出
      if (!round.streamed) emit(compressThoughtForStream(thought))
    } else if (thoughtRaw && countLargeCodeFences(thoughtRaw) > 0) {
      emit('⋯ 已省略正文整文件代码块（请用工具写盘）…\n')
    }

    if (!calls.length) {
      if (serializedToolName) {
        if (nativeToolProtocolNudgeCount >= 1) {
          return failHost(
            `模型连续在正文中输出工具 JSON（${serializedToolName}），未返回原生 tool_calls；本轮已停止且未执行该 JSON。`,
          )
        }
        nativeToolProtocolNudgeCount += 1
        messages.push({ role: 'assistant', content: thoughtRaw || thought || '' })
        messages.push({
          role: 'user',
          content: `【系统·工具协议】上一条正文中的 ${serializedToolName} JSON 不是有效工具调用，且不会被执行。请使用接口已提供的原生 tool_calls 重新发起该调用。`,
        })
        forceToolsNext = true
        maxTurns = Math.min(
          MAX_TURNS + VERIFY_EXTRA_TURNS,
          Math.max(maxTurns, turn + 2),
        )
        continue
      }
      const unfinishedTodoItems = ctx.todos.filter((item) => item?.status !== 'completed')
      const deferredExecution =
        (mode === 'agent' || readOnlyPlan) &&
        unfinishedTodoItems.length > 0
      if (deferredExecution) {
        const checkpoint = [
          Number(ctx.writeRevision || 0),
          ...ctx.todos.map((item) => `${item.id}:${item.status}`),
        ].join('|')
        if (checkpoint !== deferredContinueCheckpoint) {
          deferredContinueCheckpoint = checkpoint
          deferredContinueCount = 0
          narrationAssistCount = 0
        }
        const visibleNarration = thoughtRaw || thought || ''
        // prompt 已占满窗口：上一轮根本没有输出空间，不能说成「只说明后续工作」。
        // 立即强制压缩较早的工具结果，不消耗空转预算。
        const outputStarved = Boolean(
          modelContextLength && roundPromptTokens > 0 &&
          roundPromptTokens + roundCompletionTokens >= modelContextLength - 32,
        )
        if (outputStarved && contextStarvedRecoveries < 2) {
          contextStarvedRecoveries += 1
          forceCompactOnce = true
          messages.push({
            role: 'user',
            content:
              '【系统·上下文已满】上一轮输入已占满上下文窗口，输出被截断，所以没有正文或工具调用。' +
              '本轮已压缩较早的工具结果；现在直接调用下一步工具（修改/验证或更新待办），' +
              '不要重复读取仍在上下文中的区间。',
          })
          emit(`\n⋯ 上下文窗口已满，压缩较早内容后继续（${contextStarvedRecoveries}/2）…\n`)
          maxTurns = Math.min(
            MAX_TURNS + VERIFY_EXTRA_TURNS * 6,
            Math.max(maxTurns, turn + 4),
          )
          continue
        }
        // 模型明确说明“要看 X 的第 A-B 行”却没调用工具时，Host 代读一次并回填真实内容；
        // 这是真实执行，不占用空转预算，避免本地模型因忽略 tool_choice 白耗 6 轮。
        const narratedRead = await completeNarratedRead(visibleNarration || roundReasoning, {
          visible: Boolean(visibleNarration.trim()),
        })
        if (narratedRead) {
          if (narratedRead.visible) pushNarrationOnce(narratedRead.narration)
          messages.push({ role: 'user', content: narratedRead.feedback })
          forceToolsNext = true
          maxTurns = Math.min(
            MAX_TURNS + VERIFY_EXTRA_TURNS * 6,
            Math.max(maxTurns, turn + 4),
          )
          continue
        }
        if (deferredContinueCount >= DEFERRED_CONTINUE_MAX) {
          const lastNarration = String(thought || thoughtRaw || roundReasoning || '').trim().slice(0, 200)
          const starvedNote = outputStarved
            ? ' 最后一轮输出被上下文窗口截断，可压缩上下文后重试。'
            : ''
          return failHost(
            `模型连续 ${DEFERRED_CONTINUE_MAX} 次只说明后续工作而未继续执行；任务未完成。${lastNarration ? `最近说明：「${lastNarration}」` : ''}${starvedNote}`,
            { errorType: 'no-progress', retryable: true },
          )
        }
        deferredContinueCount += 1
        pushNarrationOnce(thought || thoughtRaw)
        messages.push({
          role: 'user',
          content: workProgressNudgeLines({
            todos: ctx.todos,
            toolTrace,
            writtenPaths,
            verification: ctx.verification,
            taskProgress: ctx.taskProgress.summary(ctx.todos),
            mcpRuntime: Boolean(mcpRuntime),
            heading: deferredContinueCount >= 2 ? '【待办推进】' : '【系统·自动继续】',
          }).join('\n'),
        })
        forceToolsNext = true
        maxTurns = Math.min(
          MAX_TURNS + VERIFY_EXTRA_TURNS * 6,
          Math.max(maxTurns, turn + 4),
        )
        emit(`\n⋯ 自动继续：检测到原任务未完成（${deferredContinueCount}/${DEFERRED_CONTINUE_MAX}）…\n`)
        continue
      }
      const obligation = mode === 'agent' ? pendingTaskObligation() : null
      if (obligation) {
        // 只有“同一验收缺口且写入版本未变”才累加重试。
        // 移动文件或每清除一个旧引用都是真实进展，不应消耗无进展的三次上限。
        const obligationCheckpoint = [
          obligation.type,
          Number(ctx.writeRevision || 0),
          ...obligation.contextPaths.map((rel) => String(rel).replace(/^\.\//, '')).sort(),
        ].join('|')
        if (obligationCheckpoint !== taskObligationCheckpoint) {
          taskObligationCheckpoint = obligationCheckpoint
          taskObligationNudgeCount = 0
        }
        if (taskObligationNudgeCount >= 3) {
          return failHost(`任务完成条件未满足：${obligation.message}`)
        }
        taskObligationNudgeCount += 1
        const contexts = []
        for (const rel of obligation.contextPaths.slice(0, 10)) {
          const read = await runTool('read_file', { path: rel, limit: 260 }, ctx)
          const readOk = read?.ok !== false
          toolTrace.push({
            tool: 'read_file',
            detail: 'auto-obligation-context',
            path: rel,
            args: { path: rel },
            ok: readOk,
            output: readOk ? undefined : String(read?.error || '').slice(0, 2000),
            exitCode: readOk ? 0 : 1,
          })
          if (readOk && read?.content) contexts.push(`${rel}：\n${String(read.content).slice(0, 5000)}`)
        }
        pushNarrationOnce(thought || thoughtRaw)
        messages.push({
          role: 'user',
          content: [
            `【系统·任务验收未完成】${obligation.message}`,
            ...contexts,
            '继续调用工具直到该条件满足，然后再统一验证；不要只输出计划。',
          ].filter(Boolean).join('\n\n'),
        })
        forceToolsNext = true
        maxTurns = Math.min(
          MAX_TURNS + VERIFY_EXTRA_TURNS * VERIFY_REPAIR_MAX,
          Math.max(maxTurns, turn + 4),
        )
        continue
      }

      const asksForBuildSummary =
        mode === 'agent' &&
        /(?:运行|执行|检查).{0,20}(?:build|构建)|(?:build|构建).{0,20}(?:脚本|命令)/i.test(String(opts.userLine || '')) &&
        toolTrace.some((item) =>
          item?.ok !== false && item?.tool === 'run_command' && /build/i.test(String(item?.detail || '')),
        )
      if (asksForBuildSummary && buildSummaryNudgeCount < 1) {
        buildSummaryNudgeCount += 1
        pushNarrationOnce(thought || thoughtRaw)
        messages.push({
          role: 'user',
          content: [
            '【系统·构建已成功】不要再调用工具。请根据已有的 package/build 脚本检索结果，用 1–3 句说明构建成功、生成目录和关键产物的准确路径。',
            searchEvidenceText() ? `已有检索证据：\n${searchEvidenceText()}` : '',
          ].filter(Boolean).join('\n\n'),
        })
        forceToolsNext = false
        forcePlainAnswerNext = true
        maxTurns = Math.min(
          MAX_TURNS + VERIFY_EXTRA_TURNS,
          Math.max(maxTurns, turn + 2),
        )
        continue
      }

      if (mode === 'ask' && !readOnlyPlan && !investigation && ctx.codeSearchResults.size > 0) {
        const fallbackAnswer = deterministicSearchAnswer()
        if (fallbackAnswer) {
          finalText = fallbackAnswer
          toolNudgeCount = TOOL_NUDGE_MAX
        }
      }

      // 模型停止调用工具，表示连续写入阶段结束；此时才验证整个多文件事务。
      if (
        mode === 'agent' &&
        hasAppliedObjective() &&
        !ctx.ranVerify
      ) {
        const unresolved = unresolvedIdentifierReferences()
        if (unresolved.size) {
          if (relatedFilesNudgeCount >= 2) {
            const detail = [...unresolved.entries()]
              .map(([identifier, paths]) => `${identifier}: ${paths.join('、')}`)
              .join('；')
            return failHost(`跨文件修改未闭合（${detail}）。`)
          }
          relatedFilesNudgeCount += 1
          const contexts = []
          for (const [identifier, paths] of unresolved) {
            for (const rel of paths.slice(0, 8)) {
              const read = await runTool('read_file', { path: rel, limit: 240 }, ctx)
              const readOk = read?.ok !== false
              toolTrace.push({
                tool: 'read_file',
                detail: 'auto-related-context',
                path: rel,
                args: { path: rel },
                ok: readOk,
                output: readOk ? undefined : String(read?.error || '').slice(0, 2000),
                exitCode: readOk ? 0 : 1,
              })
              if (readOk && read?.content) {
                contexts.push(`${identifier} 仍出现于 ${rel}：\n${String(read.content).slice(0, 5000)}`)
              }
            }
          }
          if (thought || thoughtRaw) messages.push({ role: 'assistant', content: thought || thoughtRaw })
          messages.push({
            role: 'user',
            content: [
              '【系统·跨文件事务未闭合】你已开始重命名，但同次检索命中仍有未处理的定义、导入或调用点。',
              ...contexts,
              '立即用 multi_edit 一次修改全部剩余文件，或逐个 search_replace；全部完成后再统一验证。不要只解释。',
            ].join('\n\n'),
          })
          forceToolsNext = true
          maxTurns = Math.min(
            MAX_TURNS + VERIFY_EXTRA_TURNS * VERIFY_REPAIR_MAX,
            Math.max(maxTurns, turn + 4),
          )
          continue
        }
        if (thought || thoughtRaw) {
          messages.push({ role: 'assistant', content: thought || thoughtRaw })
        }
        const transactionVerification = await verifyWriteTransaction()
        if (transactionVerification?.ok === false) {
          // Cursor：环境不可用不算验证失败，跳过修复环继续收尾或推进待办。
          if (transactionVerification.errorCode === 'verification-unavailable') {
            // fall through
          } else {
            verifyRepairCount += 1
            if (verifyRepairCount >= VERIFY_REPAIR_MAX) {
              return failHost(`连续 ${VERIFY_REPAIR_MAX} 次事务验证失败。`)
            }
            forceToolsNext = true
            maxTurns = Math.min(
              MAX_TURNS + VERIFY_EXTRA_TURNS * VERIFY_REPAIR_MAX,
              Math.max(maxTurns, turn + 4),
            )
            continue
          }
        }
      }

      // 失败的检查可指导修复；缺失验证环境只保留阻塞，不重复执行。
      if (
        mode === 'agent' &&
        hasAppliedObjective() &&
        !verificationClosed(ctx) &&
        ctx.verification?.status !== 'unavailable' &&
        verifyRepairCount < VERIFY_REPAIR_MAX &&
        verifyNudgeCount < VERIFY_REPAIR_MAX
      ) {
        verifyNudgeCount += 1
        forceToolsNext = true
        maxTurns = Math.min(
          MAX_TURNS + VERIFY_EXTRA_TURNS * VERIFY_REPAIR_MAX,
          Math.max(maxTurns, turn + 1 + VERIFY_EXTRA_TURNS),
        )
        const failure = String(ctx.lastVerificationOutput || '').trim().slice(-4_000)
        if (thought || thoughtRaw) {
          messages.push({ role: 'assistant', content: thought || thoughtRaw })
        }
        messages.push({
          role: 'user',
          content: ctx.ranVerify
            ? [
                `【系统·自动修复 ${Math.max(1, verifyRepairCount)}/${VERIFY_REPAIR_MAX}】最近一次验证失败，任务尚未完成。`,
                failure ? `真实失败输出：\n${failure}` : '',
                '根据错误重新定位相关源码与现有测试；优先修改现有文件，禁止另建测试来绕过失败。修复后必须再次 run_tests（或运行原失败命令），直到成功。不要询问用户。',
              ].filter(Boolean).join('\n\n')
            : '【系统】你已改盘但尚未验证成功。立即调用 run_tests（或运行项目原有测试命令）；失败则根据真实输出修复并再次验证。不要询问用户。不要只输出计划。',
        })
        emit(ctx.ranVerify
          ? `\n⋯ 自动修复：验证失败，继续处理（${Math.max(1, verifyRepairCount)}/${VERIFY_REPAIR_MAX}）…\n`
          : '\n⋯ 系统催促：写盘后验证…\n')
        continue
      }

      if (mode === 'agent' && hasAppliedObjective() && !verificationClosed(ctx)) {
        const unavailable = ctx.verification?.status === 'unavailable'
        if (!unavailable || ctx.todos.every((item) => item.status === 'completed')) {
          if (thought || thoughtRaw) finalText = thought || thoughtRaw
          return failHost(ctx.lastVerificationOutput || '工作区改动尚未通过验证。', {
            errorType: unavailable ? 'verification-unavailable' : 'verification-failed',
            retryable: true,
          })
        }
      }
      const externalChanges = changedAfterWrite()
      if (externalChanges.length) {
        ctx.ranVerify = false
        ctx.verificationPassed = false
        saveProgress('verifying')
        return failHost(`验证结束前发现文件已发生外部变更：${externalChanges.join('、')}。`, {
          errorType: 'workspace-conflict',
        })
      }

      // 2) 未完成写任务 / 编辑恢复 / 「只说接下来要用工具」→ 强制原生 tool_calls；
      // 真正可零工具收尾的是已给出实质答案的普通问答（不是计划口述）。
      const planOnly = looksLikeDeferredToolPlan(thoughtRaw || thought || finalText)
      const needTools =
        ctx.editRecoveryPaths.size > 0 ||
        (mode !== 'ask' && requireAppliedWrite && !hasAppliedObjective()) ||
        planOnly
      if (needTools && toolNudgeCount < TOOL_NUDGE_MAX) {
        toolNudgeCount += 1
        forceToolsNext = true
        maxTurns = Math.min(
          MAX_TURNS + VERIFY_EXTRA_TURNS,
          Math.max(maxTurns, turn + 1 + VERIFY_EXTRA_TURNS),
        )
        messages.push({
          role: 'assistant',
          content: thought || thoughtRaw || '',
        })
        messages.push({
          role: 'user',
          content:
            ctx.editRecoveryPaths.size > 0
              ? `【系统·编辑恢复】任务尚未完成。立即 read_file 重新读取：${[...ctx.editRecoveryPaths].join('、')}；然后用精确 search_replace 或 write_file 重试并完成全部相关文件，最后统一 run_tests。不要只解释失败。`
              : planOnly || mode === 'ask'
              ? '【系统】禁止只描述计划。你刚才说要调用工具却没有发出原生 tool_calls。立即调用 code_search 和/或 read_file / list_dir（按需），基于工具结果再回答。禁止再说「接下来将…」。禁止 grep/rg。'
              : '【系统·明确写任务未完成】根据用户当前目标与已获得的真实证据，调用相关读取、编辑和验证工具完成任务。禁止假设用户未指定的技术栈或实现方案。',
        })
        emit('\n⋯ 系统催促：必须调用工具…\n')
        continue
      }
      if (planOnly) {
        return failHost('模型只描述将要调用的工具，未实际发出 tool_calls；本轮未完成。', {
          truncated: true,
          content: finalText,
          errorType: 'analysis-incomplete',
          retryable: true,
        })
      }

      // 3) 已读未写（编辑任务）
      if (
        mode === 'agent' &&
        requireAppliedWrite &&
        readPaths.size > 0 &&
        !hasAppliedObjective() &&
        !editNudgeUsed
      ) {
        editNudgeUsed = true
        forceToolsNext = true
        maxTurns = Math.min(
          MAX_TURNS + VERIFY_EXTRA_TURNS,
          Math.max(maxTurns, turn + 1 + VERIFY_EXTRA_TURNS),
        )
        messages.push({
          role: 'user',
          content:
            '【系统】你已 read_file 但尚未改盘。立即 search_replace 或 write_file 完成用户要求的修改，然后 run_tests。禁止在正文贴整文件。禁止询问确认。',
        })
        emit('\n⋯ 系统催促：读后须写盘…\n')
        continue
      }

      // 4) 整文件刷屏 / 推销下一步：强制短自然语言收尾（不再调工具）
      const bloated =
        countLargeCodeFences(thoughtRaw || thought) > 0 || looksLikeUpsell(thoughtRaw || thought)
      if (
        bloated &&
        !summaryNudgeUsed &&
        mode !== 'ask' &&
        (writtenPaths.size > 0 || toolTrace.length > 0)
      ) {
        summaryNudgeUsed = true
        forceToolsNext = false
        maxTurns = Math.min(
          MAX_TURNS + VERIFY_EXTRA_TURNS,
          Math.max(maxTurns, turn + 1 + VERIFY_EXTRA_TURNS),
        )
        messages.push({
          role: 'assistant',
          content: thought || thoughtRaw || '',
        })
        messages.push({
          role: 'user',
          content:
            '【系统】删除整文件代码块与「下一步/P2」推销。用 1–3 句自然语言说明完成了什么与测试结果；不要「改动/路径/测试/未改」模板。不要再调用工具（除非尚未跑测且必须立刻 run_tests）。',
        })
        emit('\n⋯ 系统催促：简短收尾…\n')
        continue
      }

      if (
        mode === 'agent' &&
        requireAppliedWrite &&
        !hasAppliedObjective()
      ) {
        return failHost('模型在自动执行后仍未产生任何文件修改，任务未完成。')
      }

      if (mode === 'ask' && !readOnlyPlan && !investigation) {
        const fallbackAnswer = deterministicSearchAnswer()
        if (fallbackAnswer) finalText = fallbackAnswer
      }
      const buildPassed =
        mode === 'agent' &&
        toolTrace.some((item) =>
          item?.ok !== false && item?.tool === 'run_command' && /build/i.test(String(item?.detail || '')),
        )
      if (buildPassed && (!String(finalText || '').trim() || !/(?:dist|build|out)\//i.test(finalText))) {
        const evidence = searchEvidenceText()
        finalText = [
          '构建已成功。',
          evidence ? `生成目录与关键产物依已读取的构建脚本为：\n${evidence}` : '',
        ].filter(Boolean).join('\n')
      }

      if (!hasRequiredMcpEvidence()) {
        return failHost('本轮明确要求 MCP 工具，但未获得成功调用结果。')
      }

      if (requestId) activeHost.delete(requestId)
      recordTelemetry('success')
      const checkpointId = ctx.checkpointId
      await closeMcpRuntime()
      return finalizeHostResult({
        ok: true,
        content: finalText || '（无输出）',
        ...(opts.captureFinalResponse ? { finalResponse: thoughtRaw || '' } : {}),
        deferredWrites,
        writtenPaths: [...writtenPaths],
        alreadyAppliedPaths: [...confirmedAppliedPaths],
        filePatches: [...filePatches],
        toolTrace,
        turns: turnCount,
        mode,
        model: usedModel,
        backend: usedBackend,
        verified: ctx.verificationPassed,
        todos: [...ctx.todos],
        taskProgress: ctx.taskProgress.snapshot({
          writeRevision: ctx.writeRevision,
          confirmedAppliedPaths,
          todos: ctx.todos,
        }),
        ...(ctx.proposal ? { proposal: ctx.proposal } : {}),
        usage: usageSnapshot(),
        checkpointId,
      })
    }

    pushAssistantWithTools(messages, round, round.dialect)
    const results = []
    const reusedEvidence = []
    const startingRevision = ctx.writeRevision
    const startingCompleted = ctx.todos.filter((item) => item.status === 'completed').length
    const startingVerification = ctx.verification
    // 证据记到“本轮开始时”的待办，避免同轮 todo_write 切换步骤后错配。
    const roundActiveTodoId = ctx.taskProgress.activeTodo(ctx.todos)?.id || ''
    const roundEvidenceKeys = []
    let hasNewEvidence = false
    for (const [callIndex, call] of calls.entries()) {
      if (cancelState.cancelled) break
      if (path.resolve(loadWorkspace() || '.') !== root) {
        return failHost('任务已暂停，工作区发生切换。请切回任务原工作区后继续。', { errorType: 'workspace-changed' })
      }
      // 将 Cursor/常见本地模型的参数方言归一到 Host 内置工具，后续仍经过 schema、路径边界和原子事务检查。
      if (call.name === 'code_search' && call.args && typeof call.args === 'object') {
        call.args.query = normalizeCodeSearchQuery(call.args.query)
      }
      if (call.name === 'move_file' && call.args && typeof call.args === 'object') {
        if (call.args.from == null) call.args.from = call.args.source ?? call.args.src
        if (call.args.to == null) call.args.to = call.args.destination ?? call.args.dest ?? call.args.dst
      }
      if (call.name === 'write_file' && call.args && typeof call.args === 'object') {
        const oldString = call.args.old_string ?? call.args.before ?? call.args.search ?? call.args.search_pattern
        const newString = call.args.new_string ?? call.args.after ?? call.args.replace ?? call.args.replace_pattern
        if (
          call.args.content == null &&
          typeof oldString === 'string' &&
          typeof newString === 'string'
        ) {
          call.name = 'search_replace'
          call.args = {
            path: call.args.path ?? call.args.file ?? call.args.file_path,
            old_string: oldString,
            new_string: newString,
            ...(call.args.replaceAll ? { replaceAll: true } : {}),
          }
        }
      }
      if (call.name === 'search_replace' && call.args && typeof call.args === 'object') {
        const oldString = call.args.old_string ?? call.args.before ?? call.args.search ?? call.args.pattern ?? call.args.search_pattern
        const newString = call.args.new_string ?? call.args.after ?? call.args.replace ?? call.args.replacement ?? call.args.replace_pattern
        const filePaths = Array.isArray(call.args.files)
          ? call.args.files
          : Array.isArray(call.args.file_paths)
            ? call.args.file_paths
            : null
        if (filePaths && typeof oldString === 'string' && typeof newString === 'string') {
          call.name = 'multi_edit'
          call.args = {
            edits: filePaths.map((file) => ({
              path: String(file || ''),
              old_string: oldString,
              new_string: newString,
              ...(call.args.replaceAll ? { replaceAll: true } : {}),
            })),
          }
        } else {
          if (call.args.old_string == null && typeof oldString === 'string') call.args.old_string = oldString
          if (call.args.new_string == null && typeof newString === 'string') call.args.new_string = newString
          if (call.args.path == null) {
            const pathAlias = call.args.file ?? call.args.file_path
            if (typeof pathAlias === 'string') call.args.path = pathAlias
          }
        }
      }
      const label = agentTraceToolLabel(call.name)
      const argHint = toolArgHint(call)
      const callId = `tool:${turnCount}:${callIndex}`
      const pathHint =
        typeof call.args?.path === 'string'
          ? String(call.args.path).replace(/\\/g, '/')
          : undefined
      // Cursor：先发 running 行 + 结构化事件，再执行（边跑边见轨迹）
      emit(`\n⋯ ${label}${argHint ? ` · ${argHint}` : ''}…\n`)
      emitTool({
        type: 'tool',
        callId,
        name: label,
        tool: call.name,
        arg: argHint || undefined,
        path: pathHint,
        status: 'running',
      })
      const argsCheck = toolCallProtocol.validateToolArguments(
        call.args,
        activeToolSchemas[call.name],
      )
      const recoveryTargets = mutationPaths(call)
        .map((candidate) => String(candidate || '').replace(/^[/\\]+/, '').replace(/\\/g, '/'))
        .filter(Boolean)
      const sameFileWriteFallback =
        call.name === 'write_file' &&
        recoveryTargets.length > 0 &&
        recoveryTargets.length === ctx.editRecoveryPaths.size &&
        recoveryTargets.every((rel) => {
          if (!ctx.editRecoveryPaths.has(rel)) return false
          const abs = resolveSafeHostPath(root, rel)
          if (!abs || !fs.existsSync(abs)) return false
          const expected = ctx.readSnapshots.get(rel)
          return Boolean(expected && expected === contentFingerprint(fs.readFileSync(abs, 'utf8')))
        })
      const recoveryBlocked =
        mode === 'agent' &&
        isHostMutationTool(call.name) &&
        ctx.editRecoveryPaths.size > 0 &&
        !sameFileWriteFallback
      const result = !Object.hasOwn(activeToolSchemas, call.name)
        ? { ok: false, error: '当前回合没有授权使用此工具。' }
        : recoveryBlocked
        ? {
            ok: false,
            error: `上一次编辑失败后尚未重新读取真实文件：${[...ctx.editRecoveryPaths].join('、')}。请先 read_file，再重新编辑；不得改测试或其他文件绕过失败。`,
          }
        : argsCheck.ok
          ? await runTool(call.name, call.args, ctx)
          : { ok: false, argumentError: true, error: `工具「${call.name}」参数无效：${argsCheck.error}` }
      if (ctx.mcpRuntime?.routes?.has(call.name) && !result?.outcomeUnknown) {
        ctx.pendingMcpInvocation = null
      }
      if (mode === 'agent' && call.name === 'read_file' && result?.ok) {
        ctx.editRecoveryPaths.delete(result.path)
      }
      if (mode === 'agent' && isHostMutationTool(call.name) && result?.ok) {
        for (const rel of recoveryTargets) ctx.editRecoveryPaths.delete(rel)
      }
      if (
        mode === 'agent' &&
        !recoveryBlocked &&
        isHostMutationTool(call.name) &&
        result?.ok === false &&
        result?.argumentError !== true &&
        result?.preserveExisting !== true
      ) {
        for (const candidate of mutationPaths(call)) {
          const rel = String(candidate || '').replace(/^[/\\]+/, '').replace(/\\/g, '/')
          if (rel) ctx.editRecoveryPaths.add(rel)
        }
      }
      results.push(result)
      const evidence = workspaceEvidenceSignature(call, result)
      if (evidence) roundEvidenceKeys.push(evidence)
      const unseenRead = evidence && call.name === 'read_file' && result.path
        ? hasUnseenReadLines(readEvidenceCoverage, result, ctx.readSnapshots.get(result.path)) : null
      const isRepeat = Boolean(evidence && (unseenRead === false || prewriteEvidence.has(evidence)))
      reusedEvidence.push(isRepeat)
      if (evidence && !isRepeat) {
        prewriteEvidence.add(evidence)
        hasNewEvidence = true
      }
      const fail = result?.ok === false
      const actualPath = result?.path || pathHint
      if (fail) toolFailCount += 1
      const output =
        call.name === 'run_command' || call.name === 'run_tests' || ctx.mcpRuntime?.routes?.has(call.name)
          ? String(result?.output || result?.error || '').slice(-8000)
          : call.name === 'code_search' && result?.ok !== false
            ? JSON.stringify({
                ripgrep: (result?.ripgrep || []).slice(0, 10),
                semantic: (result?.semantic || []).slice(0, 5),
                files: (result?.files || []).slice(0, 12),
                graphFiles: (result?.graph?.files || []).slice(0, 10),
              }).slice(0, 4000)
          : fail
            ? String(result?.error || result?.output || '').slice(0, 4000)
            : undefined
      if (fail) {
        emit(`\n⋯ ${label}${argHint ? ` · ${argHint}` : ''} ✗\n`)
      }
      emitTool({
        type: 'tool',
        callId,
        name: label,
        tool: call.name,
        arg: result?.command || argHint || undefined,
        path: actualPath,
        status: fail ? 'fail' : 'ok',
        ...(output ? { output } : {}),
        ...(call.name === 'todo_write' && result?.ok !== false && Array.isArray(result?.items)
          ? { todos: result.items }
          : {}),
      })
      toolTrace.push({
        tool: call.name,
        callId,
        detail: result?.command || argHint,
        path: actualPath,
        args: call.args,
        ok: !fail,
        ...(result?.errorCode ? { errorCode: result.errorCode } : {}),
        ...(result?.suggestedPaths ? { suggestedPaths: result.suggestedPaths } : {}),
        ...(VERSIONED_WORKSPACE_READS.has(call.name) && result?.ok === true
          ? { discoveryPaths: toolDiscoveryPaths(call.name, result) } : {}),
        ...(isRepeat ? { reusedEvidence: true } : {}),
        // 供前端底栏回显 Bash（不重跑）；限长防刷屏
        output,
        exitCode:
          typeof result?.exitCode === 'number' ? result.exitCode
            : call.name === 'run_tests' || call.name === 'run_command' ? undefined : fail ? 1 : 0,
      })
      try {
        const phase = call.name === 'propose_plan' ? 'planning'
          : mode !== 'agent' ? 'assessing'
            : ctx.ranVerify ? 'verifying' : 'applying'
        saveProgress(phase)
      } catch (error) {
        return failHost(`无法保存任务进度：${error?.message || String(error)}`)
      }
      if (result?.outcomeUnknown) {
        return failHost(`MCP「${call.name}」未确认调用结果：${result.error}。请先在原 MCP 服务核对执行结果。`, {
          errorType: 'mcp-outcome-unknown',
        })
      }
    }
    if (cancelState.cancelled) {
      return failHost('aborted', { aborted: true, content: '（已中止）' })
    }
    const pushedToolResults = pushToolResults(messages, calls, results, round.dialect, root, reusedEvidence, toolResultKeepRecent)

    if (calls.some((call) => call.name === 'todo_write')) {
      maxTurns = plannedTurnLimit(maxTurns, ctx.todos.length)
    }

    const wroteThisRound = ctx.writeRevision !== startingRevision

    // 固定轮次不能在模型仍在获得新的真实工作区证据时把写入任务提前截断。
    // 只有成功且首次出现的只读调用才算进展；重复调用、失败调用和文本表态都不延长执行。
    if (mode === 'agent' && requireAppliedWrite && !hasAppliedObjective() && hasNewEvidence) {
      prewriteProgressPending = true
    }
    const completedNow = ctx.todos.filter((item) => item.status === 'completed').length
    const todoAdvanced = completedNow > startingCompleted
    const verifiedThisRound = ctx.verification?.status === 'passed' && startingVerification?.status !== 'passed'
    // 任务账本：进展由“当前待办是否拿到新证据”决定，而不是“本轮有没有写文件”。
    // 新搜索结果、第一次读到的文件、真实写入和验证状态变化都推进当前步骤；
    // 只有同一待办重复同一证据才消耗空转预算。
    const taskObservation = ctx.taskProgress.observe({
      todos: ctx.todos,
      todoId: roundActiveTodoId,
      evidenceKeys: roundEvidenceKeys,
      writes: wroteThisRound ? [{ key: `write:${ctx.writeRevision}` }] : [],
      // 被清空/压缩后再读回来的是上下文恢复，不该算作空转（详见 task-progress.mjs）；
      // 每个待办只给固定轮数的恢复额度，额度用完后同样的重读按空转处理。
      restoredEvidence: pushedToolResults.restored,
      todoAdvanced,
      verification: ctx.verification,
    })
    const progressed = hasNewEvidence || wroteThisRound || todoAdvanced ||
      verifiedThisRound || taskObservation.progressed
    if (progressed) repeatedEvidenceNotice = false
    verificationUnavailable = ctx.verification?.status === 'unavailable'
    const unfinishedTodos = ctx.todos.some((item) => item.status !== 'completed')
    // 验证环境不可用时，不再把「未通过验证」当成空转暂停条件，避免 venv/pytest 缺失时反复只读就停死。
    const unfinishedWork = (mode === 'agent' && requireAppliedWrite && !hasAppliedObjective()) ||
      unfinishedTodos ||
      (mode === 'agent' && hasAppliedObjective() && !ctx.verificationPassed && !verificationUnavailable)
    // 连续「只检索不改写」：仅在已有落地写入后计数；账本判定本轮对当前待办没有新证据时才累加。
    // 写前多轮取证、写后换路径继续取证都是正常进展；只有重复证据才是日志里的待办空转。
    if (
      mode === 'agent' &&
      unfinishedWork &&
      hasAppliedObjective() &&
      isExploreOnlyRound(calls, results) &&
      !taskObservation.progressed
    ) {
      exploreOnlyStreak += 1
    } else if (taskObservation.progressed || !hasAppliedObjective()) {
      exploreOnlyStreak = 0
    }
    const exploreStall = unfinishedTodos && hasAppliedObjective() &&
      exploreOnlyStreak >= 2 && !taskObservation.progressed
    const repeatedMissingRead = results.some((result) => result?.errorCode === 'file-not-found' &&
      toolTrace.filter(({ errorCode, path: file }) => errorCode === 'file-not-found' && file === result.path).length > 1)
    const readLoop = (reusedEvidence.some(Boolean) || repeatedMissingRead) && calls.every(({ name }, i) =>
      reusedEvidence[i] || results[i]?.ok === false || name === 'todo_write')
    const missingPaths = [...new Set(toolTrace.filter((entry) =>
      !entry.previousAttempt && entry.errorCode === 'file-not-found').map((entry) => entry.path).filter(Boolean))]
    const pathRedirects = missingPathRedirects(toolTrace)
    const stallForRecovery = (unfinishedWork && !progressed && readLoop) || exploreStall
    progressTrace.push({
      turn: turn + 1,
      todo: taskObservation.activeTodoId,
      tools: calls.map(({ name }) => name),
      progressed,
      reason: taskObservation.reason,
      newEvidence: hasNewEvidence,
      restored: taskObservation.restoredEvidence,
      restoredRemaining: taskObservation.restoredRemaining,
      idle: taskObservation.idleStreak,
      stall: stallForRecovery,
      digestUsed: evidenceDigestNudgeCount,
      mutationUsed: todoMutationNudgeCount,
    })
    if (progressTrace.length > 80) progressTrace.splice(0, progressTrace.length - 80)
    if (stallForRecovery) {
      // 催办与收口摘要的额度按“当前待办”重置：长任务里每个步骤都可能需要一次收口，
      // 但同一步骤内仍然只给一次，避免靠反复重读无限续跑。
      const stallTodoId = ctx.taskProgress.activeTodo(ctx.todos)?.id || ''
      if (stallTodoId !== evidenceDigestTodoId) {
        evidenceDigestTodoId = stallTodoId
        evidenceDigestNudgeCount = 0
      }
      if (stallTodoId !== todoMutationNudgeTodoId) {
        todoMutationNudgeTodoId = stallTodoId
        todoMutationNudgeCount = 0
      }
      // 当前待办是否已经落过盘：重启后续跑的已应用步骤属于这种情况。
      const activeTodoHasWrite = () => ctx.taskProgress.evidenceFor(stallTodoId)
        .some((key) => key.startsWith('write:'))
      const digestReady = () => evidenceDigestNudgeCount < 1 && !missingPaths.length &&
        turn + 1 < WORK_PROGRESS_MAX_TURNS
      const pushEvidenceDigest = () => {
        const activeHasWrite = activeTodoHasWrite()
        evidenceDigestNudgeCount += 1
        exploreOnlyStreak = 0
        forceToolsNext = true
        maxTurns = Math.min(WORK_PROGRESS_MAX_TURNS, Math.max(maxTurns, turn + 3))
        messages.push({
          role: 'user',
          content: evidenceDigestLines({
            todos: ctx.todos,
            // 已应用的步骤要把它落盘的路径和上一轮验证交给模型，否则它会重审重写。
            writtenPaths: activeHasWrite
              ? [...new Set([...writtenPaths, ...confirmedAppliedPaths])]
              : writtenPaths,
            verification: activeHasWrite ? (ctx.verification || resumeVerification) : ctx.verification,
            coverage: readEvidenceCoverage,
            searches: [...ctx.codeSearches.entries()]
              .map(([query, paths]) => ({ query, hits: Array.isArray(paths) ? paths.length : 0 })),
            commands: toolTrace
              .filter((entry) => entry.ok !== false && entry.tool === 'run_command' &&
                isReadOnlyShellCommand(entry.args?.command))
              .map((entry) => String(entry.args?.command || '').slice(0, 140)),
            taskProgress: ctx.taskProgress.summary(ctx.todos),
          }).join('\n'),
        })
        emit('\n⋯ 自动继续：按已读证据收口——标记完成，或补上具体缺口…\n')
      }
      if (repeatedEvidenceNotice || exploreStall) {
        const hadVerification = ctx.ranVerify
        const stoppedDuringVerification = await verifySavedChangesBeforePause()
        if (stoppedDuringVerification) return stoppedDuringVerification
        if (!exploreStall && !hadVerification && ctx.ranVerify && turn + 1 < maxTurns) {
          messages.push({ role: 'user', content: [
            '【检查结果】已对保存的改动执行项目现有检查。依据这份新证据处理当前待办。',
            JSON.stringify(ctx.verification),
            missingPaths.length ? `已经确认不存在的路径：${missingPaths.join('、')}。无需重复读取。` : '',
            verificationUnavailable ? '验证环境不可用时不要重复跑测；先完成可落地的代码项并更新待办。' : '',
          ].filter(Boolean).join('\n') })
          continue
        }
        // 已有同名候选时直接纠正路径（即使做过 glob，仍可能在错误前缀与真实路径之间空转）。
        if (
          pathRedirects.length &&
          pathRedirectNudgeCount < 1 &&
          turn + 1 < WORK_PROGRESS_MAX_TURNS
        ) {
          pathRedirectNudgeCount += 1
          forceToolsNext = true
          maxTurns = Math.min(WORK_PROGRESS_MAX_TURNS, Math.max(maxTurns, turn + 4))
          messages.push({
            role: 'user',
            content: [
              '【路径纠正】下列路径不存在，请改用已确认的同名文件继续当前待办；禁止再 read_file 左侧路径：',
              ...pathRedirects.slice(0, 8).map((item) =>
                `${item.missing} → ${item.suggested.join(' 或 ')}${
                  item.confirmedRead.length ? `（已读过：${item.confirmedRead.join('、')}）` : ''
                }`),
              '对右侧真实路径执行修改或验证；更新待办只传原 id 与 status。',
              mcpRuntime ? '外部只读可用 mcp__ 工具；工作区改动仍走内置文件工具。' : '',
            ].filter(Boolean).join('\n'),
          })
          emit('\n⋯ 自动继续：按已确认同名路径纠正后继续执行…\n')
          continue
        }
        // 猜错路径后若尚未检索/列举/MCP 发现，再给一次探索续跑（多 Agent/任务链可同 requestId 继续）。
        if (
          missingPaths.length &&
          !discoveryAfterMissingPaths(toolTrace) &&
          pathDiscoveryNudgeCount < 1 &&
          turn + 1 < WORK_PROGRESS_MAX_TURNS
        ) {
          pathDiscoveryNudgeCount += 1
          forceToolsNext = true
          maxTurns = Math.min(WORK_PROGRESS_MAX_TURNS, Math.max(maxTurns, turn + 4))
          const basenames = [...new Set(missingPaths.map((rel) => path.posix.basename(rel)).filter(Boolean))].slice(0, 6)
          messages.push({
            role: 'user',
            content: [
              '【路径发现】已确认下列路径不存在，禁止再 read_file 它们：',
              missingPaths.slice(0, 12).join('、'),
              basenames.length
                ? `搜索以下文件名并结合导入或入口配置确认归属：${basenames.join('、')}。已读取且内容未变的文件直接使用现有结果。`
                : '请用 code_search 或 glob 定位真实路径。',
              '找到真实文件后继续当前待办的修改或验证；更新待办只传原 id 与 status。',
            ].filter(Boolean).join('\n'),
          })
          emit('\n⋯ 自动继续：缺失路径尚未检索，先定位真实文件再执行…\n')
          continue
        }
        // 当前待办已经落过盘（例如重启后续跑已写入的步骤）：先给证据摘要收口，
        // 而不是催它“再改一遍”。日志实证 mutation 提示会让模型对已修好的文件重新审计。
        if (activeTodoHasWrite() && digestReady()) {
          pushEvidenceDigest()
          continue
        }
        // 已有写入/读取证据但待办不推进：强制改文件或更新状态，而不是直接暂停。
        // 验证环境不可用时允许多催一次，避免坏 venv 直接结束未完成待办。
        const mutationNudgeBudget = verificationUnavailable ? 2 : 1
        if (
          unfinishedTodos &&
          todoMutationNudgeCount < mutationNudgeBudget &&
          turn + 1 < WORK_PROGRESS_MAX_TURNS
        ) {
          todoMutationNudgeCount += 1
          exploreOnlyStreak = 0
          forceToolsNext = true
          maxTurns = Math.min(WORK_PROGRESS_MAX_TURNS, Math.max(maxTurns, turn + 4))
          messages.push({
            role: 'user',
            content: workProgressNudgeLines({
              todos: ctx.todos,
              toolTrace,
              writtenPaths,
              verification: ctx.verification,
              taskProgress: ctx.taskProgress.summary(ctx.todos),
              mcpRuntime: Boolean(mcpRuntime),
            }).join('\n'),
          })
          emit('\n⋯ 自动继续：待办未推进，按已有证据执行修改…\n')
          continue
        }
        // 已有充分证据、验证也可能已经通过时，模型常因“不确定是否改完”反复重读。
        // 给出本步真实证据清单和强制二选一（标记完成 / 指出具体缺口），再决定是否暂停。
        if (digestReady()) {
          pushEvidenceDigest()
          continue
        }
        const blockers = missingPaths.length ? ` 确认不存在的路径：${missingPaths.join('、')}。` : ''
        const verifyNote = verificationUnavailable
          ? ' 验证环境不可用，请先完成代码待办，不要重复跑测。'
          : ''
        const ledgerNote = ` 任务账本：${ctx.taskProgress.summary(ctx.todos)}。`
        return failHost(`重复读取后，当前任务仍没有新的执行证据。${blockers}${verifyNote}${ledgerNote} 已保存待办和检查点，可从当前步骤继续。`, {
          errorType: 'no-progress',
          retryable: true,
        })
      }
      repeatedEvidenceNotice = true
      messages.push({
        role: 'user',
        content: [
          exploreStall
            ? `【执行进度】当前待办连续多轮没有新证据（${ctx.taskProgress.summary(ctx.todos)}）；重复检索不推进，必须改文件或换未覆盖的路径。`
            : '【执行进度】重复读取的实际结果没有变化。',
          pathRedirects.length
            ? `路径纠正：${pathRedirects.slice(0, 6).map((item) => `${item.missing}→${item.suggested[0]}`).join('；')}。`
            : missingPaths.length
              ? `已确认不存在：${missingPaths.slice(0, 8).join('、')}。不要再读取这些路径；用 code_search/glob${
                  mcpRuntime ? '/mcp__ 只读工具' : ''
                } 定位真实路径后再改文件或验证。`
              : '使用现有证据推进当前待办，选择尚未覆盖的路径或范围，执行对应修改或验证。',
          verificationUnavailable ? '验证环境不可用时不要重复跑测。' : '',
          '更新已保存的待办时只传原 id 和 status。若缺少所需信息，指出具体阻塞。',
        ].filter(Boolean).join(' '),
      })
    }

    const failedEdits = calls
      .map((call, index) => ({ call, result: results[index] }))
      .filter(({ call, result }) =>
        isHostMutationTool(call?.name) &&
        result?.ok === false &&
        result?.argumentError !== true &&
        result?.preserveExisting !== true,
      )
    if (mode === 'agent' && requireAppliedWrite && failedEdits.length) {
      forceToolsNext = true
      maxTurns = Math.min(
        MAX_TURNS + VERIFY_EXTRA_TURNS * VERIFY_REPAIR_MAX,
        Math.max(maxTurns, turn + 4),
      )
      messages.push({
        role: 'user',
        content: [
          '【系统·编辑恢复】刚才的文件编辑没有成功，任务尚未完成。',
          ...failedEdits.map(({ call, result }) =>
            `${call.name}${call.args?.path ? ` ${call.args.path}` : ''}: ${String(result.error || '未知错误').slice(0, 1000)}`),
          '先 read_file 读取真实文件内容，再用精确的 search_replace 或 write_file 重试；写入后运行验证。不要只总结错误。',
        ].join('\n'),
      })
    }

    const lastTestFail = results.some(
      (r, i) =>
        (calls[i]?.name === 'run_tests' || calls[i]?.name === 'run_command') &&
        r &&
        r.ok === false &&
        r.errorCode !== 'verification-unavailable' &&
        (calls[i]?.name === 'run_tests' || isVerificationCommand(calls[i]?.args?.command, ctx.userLine)) &&
        typeof r.exitCode === 'number' &&
        r.exitCode !== 0,
    )
    if (lastTestFail && mode === 'agent') {
      // 用户常明确要求“先跑失败测试”用于定位。写盘前的预期失败是诊断证据，
      // 只有本事务已产生写入后的验证失败，才消耗三次修复上限。
      const failedAfterWrite = hasAppliedObjective()
      if (failedAfterWrite) verifyRepairCount += 1
      if (failedAfterWrite && verifyRepairCount >= VERIFY_REPAIR_MAX) {
        return failHost(`连续 ${VERIFY_REPAIR_MAX} 次验证失败。`)
      }
      forceToolsNext = true
      const failureOutput = results
        .map((result, index) =>
          (calls[index]?.name === 'run_tests' || (calls[index]?.name === 'run_command' &&
            isVerificationCommand(calls[index]?.args?.command, ctx.userLine))) && result?.ok === false
            ? String(result?.output || result?.error || '')
            : '',
        )
        .filter(Boolean)
        .join('\n')
        .slice(-8_000)
      const failureContexts = []
      const queuedPaths = verificationFailureWorkspacePaths(failureOutput, root, 5)
      const seenPaths = new Set()
      while (queuedPaths.length && seenPaths.size < 8) {
        const rel = queuedPaths.shift()
        if (!rel || seenPaths.has(rel)) continue
        seenPaths.add(rel)
        const read = await runTool('read_file', { path: rel, limit: 260 }, ctx)
        const readOk = read?.ok !== false
        toolTrace.push({
          tool: 'read_file',
          detail: 'auto-failure-context',
          path: rel,
          args: { path: rel },
          ok: readOk,
          output: readOk ? undefined : String(read?.error || '').slice(0, 2000),
          exitCode: readOk ? 0 : 1,
        })
        if (!readOk || !read?.content) continue
        const content = String(read.content)
        failureContexts.push(`${rel}：\n${content.slice(0, 5000)}`)
        const gutterless = content
          .split(/\r?\n/)
          .map((line) => line.replace(/^\s*\d+\s*[|│]\s?/, ''))
          .join('\n')
        const importRe = /(?:from\s+|import\s*\()\s*['"](\.{1,2}\/[^'"]+)['"]/g
        for (let match = importRe.exec(gutterless); match; match = importRe.exec(gutterless)) {
          const imported = path.posix.normalize(path.posix.join(path.posix.dirname(rel), match[1]))
          const candidates = path.posix.extname(imported)
            ? [imported]
            : [`${imported}.js`, `${imported}.ts`, path.posix.join(imported, 'index.js')]
          for (const candidate of candidates) {
            const abs = resolveSafeHostPath(root, candidate)
            if (abs && fs.existsSync(abs) && fs.statSync(abs).isFile() && !seenPaths.has(candidate)) {
              queuedPaths.push(candidate)
              break
            }
          }
        }
      }
      messages.push({
        role: 'user',
        content: [
          '【系统·失败命令修复】刚才的命令真实失败，已自动读取堆栈文件及其本地导入源文件。',
          failureOutput ? `失败输出：\n${failureOutput.slice(-5000)}` : '',
          ...failureContexts,
          '按用户原要求修复源文件，不得通过修改测试绕过失败；修复后重新运行原命令。',
        ].filter(Boolean).join('\n\n'),
      })
      if (turn + 3 > maxTurns) {
        maxTurns = Math.min(
          MAX_TURNS + VERIFY_EXTRA_TURNS * VERIFY_REPAIR_MAX,
          Math.max(maxTurns, turn + 4),
        )
      }
    }

    const readonlyQa =
      (mode === 'ask' || Boolean(opts.readOnlyTurn)) &&
      !readOnlyPlan &&
      !requireAppliedWrite
    if (readonlyQa) {
      if (isExploreOnlyRound(calls, results)) readonlyExploreStreak += 1
      else readonlyExploreStreak = 0
    }
    const enoughReadonlyEvidence = hasEnoughReadonlyExploreEvidence(toolTrace)
    const repeatedSameQuery =
      calls.some((call) => call.name === 'code_search') &&
      [...ctx.codeSearchCounts.values()].some((count) => count >= 2)
    const shouldForceReadonlyAnswer =
      readonlyQa &&
      enoughReadonlyEvidence &&
      !readonlyAnswerNudgeUsed &&
      (repeatedSameQuery ||
        readonlyExploreStreak >= 2 ||
        reusedEvidence.filter(Boolean).length >= 2 ||
        turn + 2 >= maxTurns)
    if (shouldForceReadonlyAnswer) {
      readonlyAnswerNudgeUsed = true
      investigationReportNext = false
      forceToolsNext = false
      forcePlainAnswerNext = true
      maxTurns = Math.max(maxTurns, turn + 2)
      messages.push({
        role: 'user',
        content:
          '【系统】已获得足够的工作区证据。下一回合禁止再调用工具；直接根据已读取/检索的真实结果回答用户问题（项目用途与可优化点须落到路径与要点），不要再说「接下来检索」。',
      })
      emit('\n⋯ 证据已足够，改为直接作答…\n')
    }

    if (reportPlanTool) {
      forcePlainAnswerNext = true
      maxTurns = Math.max(maxTurns, turn + 2)
    } else if (!reportInvestigation && investigation && !readonlyAnswerNudgeUsed && ctx.todos.every((item) => item.status === 'completed') && hasRequiredMcpEvidence()) {
      const initialSize = investigationEvidence.size
      for (const [index, result] of results.entries()) {
        if (result?.ok === false) continue
        const tool = calls[index].name
        if (!['read_file', 'list_dir', 'glob', 'code_search'].includes(tool)) continue
        const evidence = tool === 'code_search'
          ? [result.ripgrep, result.semantic, result.graph?.files]
          : [result.path, result.content, result.entries, result.matches]
        investigationEvidence.add(contentFingerprint(JSON.stringify([tool, evidence])))
      }
      investigationStall = investigationEvidence.size === initialSize ? investigationStall + 1 : 0
      if (!investigationReportNext && investigationEvidence.size && (investigationStall >= 2 || turn + 1 >= maxTurns)) {
        investigationReportNext = true
        forceToolsNext = false
        // The next model request is the reporting step, using the evidence already in its context.
        maxTurns = Math.max(maxTurns, turn + 2)
        messages.push({ role: 'user', content:
          '【评估报告】根据已取得的源码和目录证据，给出按优先级排列的发现、涉及路径和建议。需要形成可实施方案且已读到相关文件时，先用 propose_plan 保存方案，再汇总评估。明确区分已核实的问题与暂未验证的判断。' })
        emit('\n⋯ 已收集项目证据，正在汇总评估…\n')
        saveProgress('reporting')
      }
    }

    if (mode === 'agent' && hasAppliedObjective()) {
      const writesBefore = observedWrites.size
      for (const [rel, snapshot] of ctx.rollbackSnapshots) {
        observedWrites.add(JSON.stringify([rel, snapshot.lastWrittenFingerprint]))
      }
      const completedBefore = observedCompletedTodos.size
      for (const item of ctx.todos) {
        if (item.status === 'completed') observedCompletedTodos.add(item.id)
      }
      const concreteProgress = observedWrites.size > writesBefore || observedCompletedTodos.size > completedBefore
      if (concreteProgress) checkpointProgressPending = true
      if (checkpointProgressPending && turn + 1 >= maxTurns && maxTurns < WORK_PROGRESS_MAX_TURNS) {
        maxTurns = Math.min(WORK_PROGRESS_MAX_TURNS, maxTurns + VERIFY_EXTRA_TURNS)
        checkpointProgressPending = false
        messages.push({ role: 'user', content:
          '【执行进展】已记录实际变更或待办进展。按原计划处理剩余项，更新待办状态，并使用项目现有检查验证改动。已写文件先按当前内容核对。' })
        emit('\n⋯ 已保存执行进展，继续核对待办与验证改动…\n')
      }
      if (wroteThisRound && !ctx.ranVerify) forceToolsNext = true
    }

    // 验证已通过、改动已落盘，模型却还在只读探索，待办停在 in_progress：
    // 这是「只剩记账和总结」的收尾态，给一轮明确收尾指令，而不是直接撞轮次上限报失败。
    if (
      mode === 'agent' &&
      hasAppliedObjective() &&
      verificationClosed(ctx) &&
      ctx.todos.some((item) => item.status !== 'completed') &&
      !verificationCloseoutNudged &&
      turn + 1 >= maxTurns &&
      maxTurns < WORK_PROGRESS_MAX_TURNS
    ) {
      verificationCloseoutNudged = true
      maxTurns = Math.min(WORK_PROGRESS_MAX_TURNS, maxTurns + VERIFY_EXTRA_TURNS)
      forceToolsNext = false
      forcePlainAnswerNext = false
      messages.push({
        role: 'user',
        content: [
          '【系统·收尾】验证已通过，改动已在工作区生效。',
          '不要再调用只读工具扩大检查范围；立即更新待办状态（已完成的标为 completed），并直接给出最终结果：改了哪些文件、执行了什么验证、结果如何。',
        ].join('\n'),
      })
      emit('\n⋯ 验证已通过，正在收尾待办与结果…\n')
    }

    if (
      mode === 'agent' &&
      requireAppliedWrite &&
      !hasAppliedObjective() &&
      prewriteProgressPending &&
      turn + 1 >= maxTurns &&
      maxTurns < WORK_PROGRESS_MAX_TURNS
    ) {
      maxTurns = Math.min(WORK_PROGRESS_MAX_TURNS, maxTurns + VERIFY_EXTRA_TURNS)
      prewriteProgressPending = false
      forceToolsNext = true
      const failures = recentToolFailureEvidence()
      messages.push({
        role: 'user',
        content: [
          '【系统·执行未完成】本轮刚获得了新的真实工作区证据，但用户要求的修改仍为零写入，不得因固定轮次提前结束。',
          failures ? `近期工具失败（真实返回）：${failures}` : '',
          '根据已读取的真实内容继续执行原任务；参数或编辑失败时按工具返回精确修正，不得猜测文件内容。',
        ].filter(Boolean).join('\n\n'),
      })
      emit(`\n⋯ 自动继续：检测到新的工作区证据且原任务仍未写入…\n`)
    }
  }

  const stoppedDuringVerification = await verifySavedChangesBeforePause()
  if (stoppedDuringVerification) return stoppedDuringVerification
  if (hasAppliedObjective() && ['failed', 'unavailable'].includes(ctx.verification?.status)) {
    return failHost(ctx.lastVerificationOutput || '工作区改动尚未通过验证。', {
      errorType: ctx.verification.status === 'unavailable' ? 'verification-unavailable' : 'verification-failed',
      retryable: true,
      truncated: true,
    })
  }
  if (ctx.todos.some((item) => item.status !== 'completed')) {
    return failHost('达到工具轮次上限，原计划还有未完成项。', { truncated: true, errorType: 'tool-turn-limit', retryable: true })
  }
  if (mode === 'agent' && hasAppliedObjective() && !verificationClosed(ctx)) {
    return failHost('达到工具轮次上限时验证尚未通过。', { truncated: true, errorType: 'tool-turn-limit' })
  }
  if (
    mode === 'agent' &&
    requireAppliedWrite &&
    !hasAppliedObjective()
  ) {
    const failures = recentToolFailureEvidence()
    return failHost(
      `达到工具轮次上限，但任务未产生任何文件修改。${failures ? ` 最近失败证据：${failures}` : ''}`,
      { truncated: true, errorType: 'tool-turn-limit' },
    )
  }
  if (!hasRequiredMcpEvidence()) return failHost('本轮明确要求 MCP 工具，但未获得成功调用结果。')
  // 只读问答：证据已够时宁可基于工具结果收口，也不要无答案的 tool-turn-limit。
  if (
    (mode === 'ask' || Boolean(opts.readOnlyTurn)) &&
    !requireAppliedWrite &&
    hasEnoughReadonlyExploreEvidence(toolTrace)
  ) {
    const synthesized =
      String(finalText || '').trim() ||
      deterministicSearchAnswer() ||
      '已检索工作区相关文件，但模型未提交完整自然语言结论。可根据上方工具结果继续追问。'
    if (requestId) activeHost.delete(requestId)
    recordTelemetry('success')
    const checkpointId = ctx.checkpointId
    await closeMcpRuntime()
    return finalizeHostResult({
      ok: true,
      content: synthesized,
      truncated: true,
      deferredWrites,
      writtenPaths: [...writtenPaths],
      alreadyAppliedPaths: [...confirmedAppliedPaths],
      filePatches: [...filePatches],
      toolTrace,
      progressTrace: progressTrace.slice(-30),
      turns: turnCount,
      mode,
      model: usedModel,
      backend: usedBackend,
      verified: false,
      todos: [...ctx.todos],
      taskProgress: ctx.taskProgress.snapshot({
        writeRevision: ctx.writeRevision,
        confirmedAppliedPaths,
        todos: ctx.todos,
      }),
      ...(ctx.proposal ? { proposal: ctx.proposal } : {}),
      usage: usageSnapshot(),
      checkpointId,
    })
  }
  // 轮次预算在收尾时耗尽，但目标已客观完成：有真实写入、验证已通过、待办全部收口。
  // 这种回合不是失败——把完整结果同时标成「执行未完成」会让正文与红卡互相矛盾，
  // 也会给出一个没有剩余工作可做的「继续此任务」。按已完成返回，沿用真实验证状态。
  if (
    mode === 'agent' &&
    hasAppliedObjective() &&
    verificationClosed(ctx) &&
    ctx.todos.length > 0 &&
    ctx.todos.every((item) => item.status === 'completed') &&
    String(finalText || '').trim()
  ) {
    if (requestId) activeHost.delete(requestId)
    recordTelemetry('success')
    const checkpointId = ctx.checkpointId
    await closeMcpRuntime()
    return finalizeHostResult({
      ok: true,
      content: finalText,
      deferredWrites,
      writtenPaths: [...writtenPaths],
      alreadyAppliedPaths: [...confirmedAppliedPaths],
      filePatches: [...filePatches],
      toolTrace,
      progressTrace: progressTrace.slice(-30),
      turns: turnCount,
      mode,
      model: usedModel,
      backend: usedBackend,
      verified: true,
      todos: [...ctx.todos],
      taskProgress: ctx.taskProgress.snapshot({
        writeRevision: ctx.writeRevision,
        confirmedAppliedPaths,
        todos: ctx.todos,
      }),
      ...(ctx.proposal ? { proposal: ctx.proposal } : {}),
      usage: usageSnapshot(),
      checkpointId,
    })
  }
  return failHost('达到工具轮次上限，模型尚未提交完整结果。', {
    truncated: true,
    content: finalText,
    errorType: 'tool-turn-limit',
  })
}

function finalizeHostResult(r) {
  let content = agentResultMarkdown(stripUpsellParagraphs(stripLargeCodeFences(stripWorkspaceWriteFencesForDisplay(String(r.content || '')))))
  const deferred = Array.isArray(r.deferredWrites) ? r.deferredWrites : []
  const writtenPaths = Array.isArray(r.writtenPaths) ? r.writtenPaths : []
  if (deferred.length && (r.mode === 'plan' || r.mode === 'propose')) {
    for (const w of deferred) {
      const fence =
        '```workspace-write\n' +
        JSON.stringify({ path: w.path, content: w.content }, null, 2) +
        '\n```'
      if (!content.includes(fence)) content = `${content}\n\n${fence}`
    }
  }
  return {
    ...r,
    writtenPaths,
    content,
  }
}
