/**
 * node scripts/check-context-compact.mjs
 */
import {
  maybeOffloadToolResult,
  clearStaleToolResults,
  stringifyToolResult,
  TOOL_RESULT_INLINE_MAX,
} from '../server/context-tool-results.mjs'
import {
  buildStructuredCompactSummary,
  compactMessagesIfNeeded,
  slimPriorMessagesForApi,
  COMPACT_CHAR_THRESHOLD,
  shouldAutoCompact,
  isSummarizeSlashCommand,
} from '../server/session-compact.mjs'
import {
  resolvePriorBudget,
  COMPACT_TOKEN_THRESHOLD,
  resolveCompactThresholds,
  DEFAULT_LOCAL_CONTEXT_TOKENS,
  LOCAL_USAGE_WINDOW_CAP,
  COMPACT_MIN_DIALOGUE_MESSAGES,
  PRIOR_KEEP_RECENT,
  PRIOR_KEEP_RECENT_DIRECT,
  LOCAL_ASK_NUM_PREDICT,
  LOCAL_DIRECT_NUM_PREDICT,
} from '../shared/context-budget.mjs'
import { compactDialogueBody } from '../shared/compact-summary.mjs'

function assert(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg)
    process.exitCode = 1
  } else {
    console.log('ok:', msg)
  }
}

const small = maybeOffloadToolResult('/tmp', 'read_file', '{"ok":true}')
assert(small.content.includes('ok') && !small.offloaded, 'small result inline')

const big = 'x'.repeat(TOOL_RESULT_INLINE_MAX + 500)
const truncated = maybeOffloadToolResult('', 'run_command', big)
assert(truncated.truncated && truncated.content.includes('[truncated'), 'no-root truncates')

const msgs = []
for (let i = 0; i < 10; i++) {
  msgs.push({ role: 'tool', content: JSON.stringify({ i, pad: 'y'.repeat(200) }) })
}
const cleared = clearStaleToolResults(msgs, { keepRecent: 3 })
assert(cleared.cleared >= 7, `cleared stale tools (${cleared.cleared})`)
assert(JSON.parse(msgs[msgs.length - 1].content).i === 9, 'kept recent tool')

const dialogue = [
  { role: 'system', content: 'sys' },
  { role: 'user', content: '请实现登录功能' },
  { role: 'assistant', content: '将改 src/auth.ts' },
  { role: 'user', content: '继续修 bug' },
  { role: 'assistant', content: '决定采用 JWT' },
  { role: 'user', content: '跑测试' },
  { role: 'assistant', content: 'Error: fail' },
  { role: 'user', content: '再试' },
  { role: 'assistant', content: 'ok' },
  { role: 'user', content: '收尾' },
  { role: 'assistant', content: 'done' },
]
const sum = buildStructuredCompactSummary(dialogue)
assert(sum && /会话摘要/.test(sum.summary), 'structured summary')
assert(/目标|意图|技术要点|当前步骤/.test(sum.summary), 'Cursor-like summary fields')

const stateCard = buildStructuredCompactSummary([
  ...dialogue,
  { role: 'assistant', content: '已修改 server/a.ts；npm test，12 passed；未完成：补云端回归。' },
])
assert(/已修改 \/ 涉及文件/.test(stateCard.summary), 'state card keeps modified files')
assert(/已验证/.test(stateCard.summary), 'state card keeps verification')
assert(/未完成 \/ 待办/.test(stateCard.summary), 'state card keeps unfinished work')
assert(/关键命令/.test(stateCard.summary), 'state card keeps commands')

const fat = [{ role: 'system', content: 's' }]
for (let i = 0; i < 40; i++) {
  fat.push({ role: 'user', content: `task ${i} ` + 'z'.repeat(3000) })
  fat.push({ role: 'assistant', content: `reply ${i} ` + 'w'.repeat(3000) })
}
const r = compactMessagesIfNeeded(fat, { threshold: COMPACT_CHAR_THRESHOLD })
assert(r.compacted && r.afterChars < r.beforeChars, 'compact shrinks')
assert(typeof r.beforeTokens === 'number', 'reports beforeTokens')

assert(shouldAutoCompact(COMPACT_CHAR_THRESHOLD), 'auto at char threshold')
assert(shouldAutoCompact(COMPACT_TOKEN_THRESHOLD * 4), 'auto at token×4 chars')
assert(!shouldAutoCompact(1000), 'no auto when small')

const localTh = resolveCompactThresholds({
  contextLength: DEFAULT_LOCAL_CONTEXT_TOKENS,
  isLocal: true,
})
assert(localTh.thresholdTokens < DEFAULT_LOCAL_CONTEXT_TOKENS, 'local threshold < window')
assert(localTh.windowTokens === DEFAULT_LOCAL_CONTEXT_TOKENS, 'local window')
assert(localTh.ratio >= 0.85, 'small window uses gentler ratio')
const cloudTh = resolveCompactThresholds({ contextLength: 128_000, isLocal: false })
assert(cloudTh.thresholdTokens === Math.floor(128_000 * 0.8), 'cloud 80% window')

assert(
  resolvePriorBudget({ contextLevel: 'agent-full', allowTools: true }).keepRecent ===
    PRIOR_KEEP_RECENT,
  'agent-full keeps full prior',
)
assert(
  resolvePriorBudget({ forceDirectChat: true }).keepRecent === PRIOR_KEEP_RECENT_DIRECT,
  'Ask uses direct prior',
)
assert(LOCAL_ASK_NUM_PREDICT >= 4096, 'Ask predict usable for mid answers')
assert(LOCAL_ASK_NUM_PREDICT < LOCAL_DIRECT_NUM_PREDICT, 'Ask predict still < Direct')
assert(COMPACT_MIN_DIALOGUE_MESSAGES >= 8, 'min dialogue before auto compact')

const shortFat = [{ role: 'system', content: 's' }]
for (let i = 0; i < 3; i++) {
  shortFat.push({ role: 'user', content: `u${i} ` + 'z'.repeat(5000) })
  shortFat.push({ role: 'assistant', content: `a${i} ` + 'w'.repeat(5000) })
}
const noEarly = compactMessagesIfNeeded(shortFat, { threshold: 100 })
assert(!noEarly.compacted, 'short dialogue never auto-compacts even if over char threshold')

const activeUser = { role: 'user', content: '保持原任务和已保存待办。' }
const nativeCall = { role: 'assistant', content: '', tool_calls: [{ id: 'latest', function: { name: 'read_file' } }] }
const toolResult = { role: 'tool', tool_call_id: 'latest', content: '真实文件内容' }
const hostHistory = [
  ...shortFat.map((message) => ({ ...message, content: message.content.slice(0, 1200) })),
  { role: 'user', content: '另一个历史问题' + 'x'.repeat(1200) },
  { role: 'assistant', content: '已经回答' + 'y'.repeat(1200) },
  activeUser, nativeCall, toolResult,
]
const protectedResult = compactMessagesIfNeeded(hostHistory, {
  protectedFrom: activeUser, contextLength: 8192, observedTokens: 7900,
})
assert(protectedResult.compacted, 'measured pressure compacts older dialogue')
assert(hostHistory.at(-3) === activeUser && hostHistory.at(-2) === nativeCall &&
  hostHistory.at(-1) === toolResult, 'compaction retains active request and native tool history')

assert(isSummarizeSlashCommand('/summarize'), 'slash summarize')
assert(isSummarizeSlashCommand('/压缩'), 'slash 压缩')
assert(!isSummarizeSlashCommand('请 summarize'), 'not bare word')

const prior = []
for (let i = 0; i < 20; i++) {
  prior.push({ role: 'user', content: `u${i} ` + 'p'.repeat(800) })
  prior.push({ role: 'assistant', content: `a${i} ` + 'q'.repeat(800) })
}
const slim = slimPriorMessagesForApi(prior, { keepRecent: 6, charCap: 500 })
assert(slim.length === 6, `slim keep recent (${slim.length})`)
assert(slim.every((m) => m.content.includes('prior truncated')), 'slim truncates long prior')
const totalBounded = slimPriorMessagesForApi(prior, {
  keepRecent: 12,
  charCap: 6_000,
  totalCharCap: 4_000,
})
assert(
  totalBounded.reduce((sum, item) => sum + item.content.length, 0) <= 4_100,
  'Host prior has a model-window total cap',
)

const askBudget = resolvePriorBudget({ forceDirectChat: true })
const askSlim = slimPriorMessagesForApi(prior, askBudget)
assert(askSlim.length === askBudget.keepRecent, `Ask slim keep (${askSlim.length})`)
assert(
  askSlim.every((m) => m.content.length <= askBudget.charCap + 80),
  'Ask slim respects charCap',
)

const forced = compactDialogueBody(prior, { force: true, keepRecent: 2 })
assert(forced && forced.messages.length <= 4, 'force compact keeps short tail')
assert(stringifyToolResult({ a: 1 }).includes('a'), 'stringify')

assert(
  LOCAL_USAGE_WINDOW_CAP >= 32_768 && LOCAL_USAGE_WINDOW_CAP <= 128_000,
  `LOCAL_USAGE_WINDOW_CAP sane (${LOCAL_USAGE_WINDOW_CAP})`,
)
const localCap = resolveCompactThresholds({
  contextLength: DEFAULT_LOCAL_CONTEXT_TOKENS,
  isLocal: true,
})
assert(
  localCap.windowTokens === DEFAULT_LOCAL_CONTEXT_TOKENS,
  'local resolve uses DEFAULT_LOCAL window',
)

// 工具环内的尾部保留压缩：较早的 tool 结果进入摘要，最近的 tool_call/tool 必须成对保留。
const loopMessages = [
  { role: 'system', content: 'sys' },
  { role: 'user', content: '修复路径遍历并验证' },
]
for (let i = 0; i < 8; i++) {
  loopMessages.push({
    role: 'assistant',
    content: `第 ${i + 1} 轮：检查 app/user_manager.py`,
    tool_calls: [{ id: `c${i}`, function: { name: 'read_file' } }],
  })
  loopMessages.push({ role: 'tool', tool_call_id: `c${i}`, content: `round-${i}-` + 'a'.repeat(7900) })
}
const tailUser = { role: 'user', content: '【待办推进】继续第 3 项' }
const tailCall = { role: 'assistant', content: '', tool_calls: [{ id: 'tail', function: { name: 'search_replace' } }] }
const tailTool = { role: 'tool', tool_call_id: 'tail', content: 'b'.repeat(7900) }
loopMessages.push(tailUser, tailCall, tailTool)
const beforeLoopChars = loopMessages.reduce((sum, m) => sum + String(m.content || '').length, 0)
const loopCompact = compactMessagesIfNeeded(loopMessages, {
  contextLength: 16_384,
  keepRecentMessages: 10,
  observedTokens: 15_000,
})
assert(loopCompact.compacted, 'in-run tail compaction fires under measured pressure')
assert(loopMessages[0].role === 'system' && loopMessages[0].content === 'sys', 'system prompt survives')
assert(loopMessages.some((m) => /会话摘要/.test(String(m.content))), 'older dialogue becomes a summary')
assert(
  loopMessages.at(-1) === tailTool &&
    loopMessages.at(-2) === tailCall &&
    loopMessages.at(-3).content === tailUser.content,
  'latest tool_call / tool result pair is preserved verbatim',
)
assert(
  loopCompact.afterChars < beforeLoopChars - 30_000,
  `tail compaction actually frees the window (${loopCompact.beforeChars}→${loopCompact.afterChars})`,
)
assert(
  loopMessages.filter((m) => m.role === 'tool' && String(m.content).length > 500).length <= 2,
  'only the most recent tool results still occupy the window',
)

if (process.exitCode) {
  console.error('\ncheck-context-compact: FAILED')
  process.exit(1)
}
console.log('\ncheck-context-compact: PASSED')
