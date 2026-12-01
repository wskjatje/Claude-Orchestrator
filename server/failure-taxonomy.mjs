/**
 * 失败分层（Failure taxonomy）。
 *
 * 同一个“任务停了”在界面上必须能分清是模型、工具、项目、工作区还是任务本身：
 * - model：模型未加载、无首响应、流式空闲、能力不支持；
 * - tool：工具协议/参数错误、MCP 结果未知；
 * - project：项目依赖、启动、测试失败；
 * - workspace：文件被外部修改、工作区被切换；
 * - task：空转、轮次/预算上限、计划未完成；
 * - user：用户主动中止。
 *
 * 分层只做归类与提示，不改变原有的 errorType 语义，保证旧调用方兼容。
 */

export const FAILURE_LAYERS = Object.freeze({
  model: { label: '模型', hint: '模型加载、能力或响应问题' },
  tool: { label: '工具', hint: '工具协议、参数或调用结果问题' },
  project: { label: '项目', hint: '项目依赖、启动或测试问题' },
  workspace: { label: '工作区', hint: '工作区状态或并发修改问题' },
  task: { label: '任务', hint: '任务计划、进展或预算问题' },
  user: { label: '用户', hint: '用户主动中止' },
})

const DEFAULT_SPEC = Object.freeze({
  layer: 'model',
  retryable: false,
  nextAction: '查看完整错误后重试；若持续失败，切换到已验证可用的模型。',
})

const SPECS = Object.freeze({
  'model-timeout': {
    layer: 'model', retryable: true,
    nextAction: '确认模型已加载后继续；本地模型可放宽等待时间或切换更小的模型。',
  },
  'model-unavailable': {
    layer: 'model', retryable: true,
    nextAction: '启动模型服务或切换到可用模型后继续。',
  },
  'model-tools-unsupported': {
    layer: 'model', retryable: false,
    nextAction: '改用声明支持 tools 的模型；不要用正文 JSON 冒充工具调用。',
  },
  'tool-protocol': {
    layer: 'tool', retryable: true,
    nextAction: '按工具返回的参数错误精确修正，再重试同一调用。',
  },
  'mcp-outcome-unknown': {
    layer: 'tool', retryable: false,
    nextAction: '先在原 MCP 服务核对调用结果，确认未产生副作用后再继续。',
  },
  'verification-failed': {
    layer: 'project', retryable: true,
    nextAction: '按项目真实测试输出修复；不要修改测试绕过失败。',
  },
  'verification-unavailable': {
    layer: 'project', retryable: true,
    nextAction: '补齐项目依赖或提供可用的验证命令；不要重复跑同一不可用检查。',
  },
  'workspace-conflict': {
    layer: 'workspace', retryable: true,
    nextAction: '审阅任务之外的文件变更，确认后再继续或撤销。',
  },
  'workspace-changed': {
    layer: 'workspace', retryable: true,
    nextAction: '切回任务原工作区后继续。',
  },
  'no-progress': {
    layer: 'task', retryable: true,
    nextAction: '从当前待办和已保存检查点继续；换一个尚未覆盖的证据或路径。',
  },
  'tool-turn-limit': {
    layer: 'task', retryable: true,
    nextAction: '从当前待办继续；优先推进未完成项，而不是重述计划。',
  },
  'task-incomplete': {
    layer: 'task', retryable: true,
    nextAction: '完成剩余待办并通过必需检查后再标记完成。',
  },
  'budget-limit': {
    layer: 'task', retryable: false,
    nextAction: '提高本轮 token/费用上限，或把任务拆成更小的步骤。',
  },
  'analysis-incomplete': {
    layer: 'task', retryable: true,
    nextAction: '补充工作区证据后重新汇总；不要只输出计划。',
  },
  'aborted': {
    layer: 'user', retryable: false,
    nextAction: '任务已按用户要求停止；可从检查点继续。',
  },
})

function inferCode(message, aborted) {
  if (aborted) return 'aborted'
  const lower = String(message || '').toLowerCase()
  if (/timeout|timed out|超时|stream idle|等待模型响应头/.test(lower)) return 'model-timeout'
  if (/mcp/.test(lower) && /未确认|结果未知|outcome/.test(lower)) return 'mcp-outcome-unknown'
  if (/tools?\b.*(不支持|unsupported|not\s+supported)|不支持.*tools/.test(lower)) return 'model-tools-unsupported'
  if (/http\s*(429|5\d\d)|rate.?limit/.test(lower)) return 'model-unavailable'
  if (/验证|verification|run_tests|pytest|断言|assert/.test(lower)) return 'verification-failed'
  if (/工作区|workspace/.test(lower)) return 'workspace-conflict'
  if (/参数|schema|argument|tool_calls|工具协议/.test(lower)) return 'tool-protocol'
  return 'request-failed'
}

/**
 * @param {{ errorType?: string, message?: string, aborted?: boolean, retryable?: boolean }} [input]
 */
export function classifyFailure({ errorType, message, aborted, retryable } = {}) {
  const code = String(errorType || inferCode(message, aborted))
  const spec = SPECS[code] || DEFAULT_SPEC
  const layer = FAILURE_LAYERS[spec.layer] ? spec.layer : 'model'
  return {
    layer,
    label: FAILURE_LAYERS[layer].label,
    code,
    message: String(message || ''),
    retryable: typeof retryable === 'boolean' ? retryable : spec.retryable,
    nextAction: spec.nextAction,
  }
}

/** 给持久化记录用的精简结构，避免把整段错误重复写盘。 */
export function failureSummary(failure, { messageLimit = 400 } = {}) {
  if (!failure || typeof failure !== 'object') return null
  return {
    layer: failure.layer,
    label: failure.label,
    code: failure.code,
    retryable: failure.retryable === true,
    message: String(failure.message || '').slice(0, messageLimit),
    nextAction: failure.nextAction || '',
  }
}
