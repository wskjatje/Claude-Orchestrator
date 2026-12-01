/**
 * 结构化会话 compact：窗口过大时用摘要替换旧 user/assistant，保留近 N 轮原文。
 * compact 管本会话；跨会话经验仍走 memory。
 * 对齐 Cursor：自动保近尾；手动 force 更狠；旧对话可归档供 read_file 回查。
 */
import fs from 'node:fs'
import path from 'node:path'
import { clearStaleToolResults, estimateMessagesChars } from './context-tool-results.mjs'
import {
  COMPACT_CHAR_THRESHOLD,
  COMPACT_TOKEN_THRESHOLD,
  COMPACT_KEEP_RECENT_TURNS,
  COMPACT_FORCE_KEEP_RECENT,
  COMPACT_MIN_DIALOGUE_MESSAGES,
  PRIOR_MESSAGE_CHAR_CAP,
  PRIOR_KEEP_RECENT,
  PRIOR_KEEP_RECENT_DIRECT,
  PRIOR_MESSAGE_CHAR_CAP_DIRECT,
  resolvePriorBudget,
  resolveLocalGenBudget,
  resolveCompactThresholds,
} from '../shared/context-budget.mjs'
import {
  buildStructuredCompactSummary,
  compactDialogueBody,
  shouldAutoCompact,
  isSummarizeSlashCommand,
  estimateMessagesTokens,
} from '../shared/compact-summary.mjs'

export {
  COMPACT_CHAR_THRESHOLD,
  COMPACT_TOKEN_THRESHOLD,
  COMPACT_KEEP_RECENT_TURNS,
  COMPACT_FORCE_KEEP_RECENT,
  COMPACT_MIN_DIALOGUE_MESSAGES,
  PRIOR_MESSAGE_CHAR_CAP,
  PRIOR_KEEP_RECENT,
  PRIOR_KEEP_RECENT_DIRECT,
  PRIOR_MESSAGE_CHAR_CAP_DIRECT,
  resolvePriorBudget,
  resolveLocalGenBudget,
  resolveCompactThresholds,
  buildStructuredCompactSummary,
  shouldAutoCompact,
  isSummarizeSlashCommand,
  estimateMessagesTokens,
  estimateMessagesChars,
}

/**
 * 发送前瘦 prior（Host / 本地 / 云端直连共用）：截断单条 + 只留近 N 条。
 * @param {Array<{ role?: string, content?: string, attachments?: unknown }>} prior
 * @param {{ keepRecent?: number, charCap?: number, totalCharCap?: number }} [opts]
 */
export function slimPriorMessagesForApi(prior, opts = {}) {
  const keep = Math.max(2, Number(opts.keepRecent) || PRIOR_KEEP_RECENT)
  const cap = Math.max(500, Number(opts.charCap) || PRIOR_MESSAGE_CHAR_CAP)
  const list = Array.isArray(prior) ? prior : []
  const filtered = list.filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
  const recent = filtered.slice(-keep)
  const mapped = recent.map((m) => {
    const content = String(m.content || '')
    const next = {
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content:
        content.length > cap
          ? content.slice(0, cap) + `\n…[prior truncated ${content.length - cap} chars]`
          : content,
    }
    if (Array.isArray(m.attachments) && m.attachments.length) {
      next.attachments = m.attachments
    }
    return next
  })
  const totalCap = Math.max(0, Math.floor(Number(opts.totalCharCap) || 0))
  if (!totalCap) return mapped
  let remaining = totalCap
  const bounded = []
  for (let i = mapped.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const item = mapped[i]
    const content = String(item.content || '')
    const take = Math.min(content.length, remaining)
    if (take <= 0) continue
    bounded.unshift({
      ...item,
      content:
        take < content.length
          ? `…[older prior truncated ${content.length - take} chars]\n${content.slice(-take)}`
          : content,
    })
    remaining -= take
  }
  return bounded
}

/**
 * @param {string} workspaceRoot
 * @param {any[]} dropped
 * @returns {string} relative path or ''
 */
function archiveDroppedTurns(workspaceRoot, dropped) {
  const root = String(workspaceRoot || '').trim()
  if (!root || !dropped?.length) return ''
  try {
    const dir = path.join(root, '.claudecode', 'compact-archive')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${Date.now()}-turns.jsonl`)
    const lines = dropped.map((m) =>
      JSON.stringify({
        role: m.role,
        content: String(m.content || '').slice(0, 50_000),
        ts: Date.now(),
      }),
    )
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
    return path.relative(root, file).replace(/\\/g, '/')
  } catch {
    return ''
  }
}

/**
 * 就地 compact：保留 system；插入摘要；保留最近 turns；清空旧 tool。
 * @param {any[]} messages
 * @param {{
 *   threshold?: number
 *   thresholdTokens?: number
 *   keepRecent?: number
 *   keepRecentTool?: number
 *   force?: boolean
 *   workspaceRoot?: string
 *   contextLength?: number|null
 *   isLocal?: boolean
 *   observedTokens?: number
 *   protectedFrom?: object
 * }} [opts]
 * @returns {{
 *   compacted: boolean
 *   beforeChars: number
 *   afterChars: number
 *   archivePath?: string
 *   beforeTokens?: number
 *   afterTokens?: number
 * }}
 */
export function compactMessagesIfNeeded(messages, opts = {}) {
  const force = Boolean(opts.force)
  const beforeChars = estimateMessagesChars(messages)
  const beforeTokens = estimateTokensFromMessages(beforeChars)

  const modelTh = resolveCompactThresholds({
    contextLength: opts.contextLength,
    isLocal: opts.isLocal,
  })
  const thresholdChars = Number(opts.threshold) || modelTh.thresholdChars
  const thresholdTokens = Number(opts.thresholdTokens) || modelTh.thresholdTokens
  const pressured = Number(opts.observedTokens) >= thresholdTokens ||
    shouldAutoCompact(beforeChars, { thresholdChars, thresholdTokens })
  const lastToolIndex = messages.findLastIndex(({ role }) => role === 'tool')
  let batchSize = 0
  for (let index = lastToolIndex; index >= 0 && messages[index].role === 'tool'; index -= 1) batchSize += 1
  const { cleared } = clearStaleToolResults(messages, {
    keepRecent: opts.keepRecentTool ?? Math.max(opts.protectedFrom ? batchSize : 0, pressured ? 2 : 4),
  })
  /**
   * 保护边界：
   * - protectedFrom：从某条消息起全部保留（会话多轮场景）。
   * - keepRecentMessages：只保留最近一段原文，且不切断 tool_call / tool 结果。
   *   Agent 工具环会让「当前任务之后」不断膨胀，若不压缩这段，窗口被旧 tool 结果占满，
   *   模型只剩几十个输出 token，只能产 thinking、发不出 tool_calls。
   *   边界落在 tool 结果上时回退到发起该批调用的 assistant，保证配对完整。
   */
  let currentIndex = opts.protectedFrom ? messages.indexOf(opts.protectedFrom) : -1
  let tailProtected = false
  if (currentIndex < 0) {
    const tailCount = Math.max(0, Math.floor(Number(opts.keepRecentMessages) || 0))
    if (tailCount > 0) {
      let idx = Math.max(1, messages.length - tailCount)
      while (idx > 1 && messages[idx]?.role === 'tool') idx -= 1
      if (idx > 1) {
        currentIndex = idx
        tailProtected = true
      }
    }
  }
  const prior = currentIndex >= 0 ? messages.slice(0, currentIndex) : messages
  const protectedMessages = currentIndex >= 0 ? messages.slice(currentIndex) : []

  const system = prior.filter((m) => m.role === 'system')
  const rest = prior.filter((m) => m.role !== 'system')
  const dialogue = rest.filter((m) => m.role === 'user' || m.role === 'assistant')
  const retainedResult = () => {
    const afterChars = estimateMessagesChars(messages)
    return {
      compacted: Boolean(currentIndex >= 0 && pressured && cleared && afterChars < beforeChars),
      beforeChars,
      afterChars,
      beforeTokens,
      afterTokens: estimateTokensFromMessages(afterChars),
    }
  }
  // 工具环的头部可能只有少量说明（大部分是 assistant + tool 批次），
  // 门槛过高会让窗口无法释放；尾部保护模式只要求 4 条对话即可摘要。
  const minimum = tailProtected
    ? 4
    : currentIndex >= 0 ? COMPACT_KEEP_RECENT_TURNS + 2 : COMPACT_MIN_DIALOGUE_MESSAGES
  if (!force && (!pressured || dialogue.length < minimum)) return retainedResult()

  const defaultKeep = force
    ? Number(opts.keepRecent) || COMPACT_FORCE_KEEP_RECENT
    : Number(opts.keepRecent) || COMPACT_KEEP_RECENT_TURNS
  const keepN = tailProtected
    ? 2
    : currentIndex >= 0
      ? Math.min(defaultKeep, Math.max(2, dialogue.length - 2))
      : defaultKeep
  const packed = compactDialogueBody(rest, {
    keepRecent: keepN,
    force,
    minMessages: tailProtected ? 4 : undefined,
  })
  if (!packed) return retainedResult()
  if (tailProtected) {
    // 尾部保护模式下 packed 只覆盖头部对话；真正的收益是丢掉较早的 tool 结果，
    // 因此用「总字符数是否下降」判断，而不是只看头部对话自身。
    const projected = estimateMessagesChars([...system, ...packed.messages, ...protectedMessages])
    if (projected >= beforeChars) return retainedResult()
  } else if (currentIndex >= 0 && packed.afterChars >= packed.beforeChars) {
    return retainedResult()
  }
  const archivePath = archiveDroppedTurns(opts.workspaceRoot || '', packed.dropped)
  if (archivePath) packed.messages[0].content += `\n归档：${archivePath}（需要细节时请 read_file 该路径）`

  messages.length = 0
  for (const s of system) messages.push(s)
  for (const m of packed.messages) messages.push(m)
  for (const m of protectedMessages) messages.push(m)

  const afterChars = estimateMessagesChars(messages)
  return {
    compacted: true,
    beforeChars,
    afterChars,
    archivePath: archivePath || undefined,
    beforeTokens,
    afterTokens: estimateTokensFromMessages(afterChars),
  }
}

function estimateTokensFromMessages(chars) {
  return Math.ceil(Math.max(0, chars) / 4)
}
