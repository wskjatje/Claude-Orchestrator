'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile, execFileSync } = require('node:child_process')
const { promisify } = require('node:util')

const execFileAsync = promisify(execFile)

const CAD = path.join(__dirname, 'vendor/cad')
const { hostResultPresentation } = require('./agent-result-presentation.cjs')
const workspaceWrite = require('./workspace-write.cjs')
const projectPreview = require('./project-preview.cjs')
const chatImages = require('./chat-images.cjs')
const support = require('./cad-support.cjs')
const agentDailyReports = require('./agent-daily-reports.cjs')
const agentExecRegistry = require('./agent-exec-registry.cjs')
const projectLogs = require('./project-logs.cjs')
const orchestrationChains = require('./orchestration-chains.cjs')
const { normalizeChainInputSchema, resolveChainInputs, substituteChainInputs } = require('./chain-inputs.cjs')
const cloudProviders = require('./cloud-providers.cjs')
const {
  isAutoModelSelection,
  loadChatModelPools,
  resolveExecutionModel,
  LOCAL_MODEL_NOT_INSTALLED_ERROR,
} = require('./resolve-execution-model.mjs')
const {
  resolveTurnPolicy,
  effectiveWriteMode,
} = require('./turn-policy.mjs')

const {
  applyWorkspaceWriteFenceItems,
  ingestTextAndApplyWorkspaceWrite,
  bulkIngestAssistantTexts,
  stripFakeWorkspaceWriteClaims,
  stripWorkspaceWriteFencesForDisplay,
} = workspaceWrite

/** 只读回合：剥写盘围栏与「已完成 N 处改动」，避免前端旧包仍刷 Edit 卡 */
function sanitizeReadonlyOrchContent(text) {
  let out = stripFakeWorkspaceWriteClaims(stripWorkspaceWriteFencesForDisplay(String(text || '')))
  out = out
    .replace(/```diff\s*[\s\S]*?```/gi, '')
    .replace(/^已完成\s*\d+\s*处改动。?\s*/gm, '')
    .replace(/\n已完成\s*\d+\s*处改动。?/g, '')
    .replace(/\n*【工作区已写入】[\s\S]*$/u, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return out
}
const { expandChainStepInstructionWithWorkspaceReads } = require('./chain-step-read-inject.cjs')
const { buildCrossAgentContextMarkdown } = require(path.join(CAD, 'memory-cross-agent.js'))
const { runLocalMcpOrchestration: runLocalMcpOrchestrationRaw } = require(
  path.join(CAD, 'local-mcp-orchestrator.js'),
)

/** 所有本地编排入口：未出现在本机 Ollama tags 的模型一律硬失败 */
async function runLocalMcpOrchestration(opts) {
  const base = opts?.ollamaBase
  const { tags, error } = await cloudProviders.probeOllamaModelTags(base)
  if (error) return { ok: false, content: '', error, aborted: false }
  const wanted = typeof opts?.orchestratorModel === 'string' ? opts.orchestratorModel.trim() : ''
  const canon =
    typeof cloudProviders.resolveInstalledOllamaTag === 'function'
      ? cloudProviders.resolveInstalledOllamaTag(wanted, tags)
      : null
  if (!canon) {
    return {
      ok: false,
      content: '',
      error: LOCAL_MODEL_NOT_INSTALLED_ERROR,
      aborted: false,
    }
  }
  return runLocalMcpOrchestrationRaw({ ...opts, orchestratorModel: canon })
}
const {
  parseDelegationEnvelope,
  normalizeDelegationSteps,
  buildExecutableDelegationInstruction,
  buildAgentRoutedInstruction,
} = require(path.join(CAD, 'multi-agent-runtime.js'))

const {
  classifyChainError,
  retryDelayMs,
  shouldRetry,
  retryHint,
} = require('./chain-error-classify.js')

/** @type {Record<string, unknown>} */
let deps = {}

/** @type {Map<string, { cancelled: boolean }>} */
const activeLocalOrchestrationRequests = new Map()

/** 显式状态机 — 合法状态转换矩阵（与服务端同步） */
const VALID_CHAIN_STATE_TRANSITIONS = {
  idle: new Set(['running', 'cancelled']),
  running: new Set(['retrying', 'completed', 'failed', 'cancelled', 'partial_success']),
  retrying: new Set(['running', 'failed', 'cancelled', 'completed']),
  completed: new Set([]),
  partial_success: new Set([]),
  failed: new Set([]),
  cancelled: new Set([]),
  paused: new Set(['running', 'cancelled']),
}

function validateStateTransition(from, to) {
  const allowed = VALID_CHAIN_STATE_TRANSITIONS[from]
  if (!allowed) return `未知源状态: ${from}`
  if (allowed.has(to)) return null
  return `非法状态转换: ${from} → ${to}`
}

/** 服务端任务链执行状态（与浏览器路由/HMR 解耦） */
const chainRunState = {
  running: false,
  stopRequested: false,
  activeRequestId: null,
  pinnedSessionId: null,
  lastError: null,
  /** 自动分发计划生成中（防止并发点击重复调用模型） */
  planning: false,
  /** 本次执行的入口标识（chains-page / chat-command / chat-quick-trigger …），仅用于审计 */
  source: null,
  /** 本次循环开始时间（ISO），供运行归档 */
  startedAt: null,
  /** 本轮是否已写入聊天完成摘要 / 归档（避免 finally 与中途重复） */
  summaryPosted: false,
  archivedRunId: null,
}

function emitChainRunStatus() {
  broadcast('orchestration:chain-status', {
    running: chainRunState.running,
    stopRequested: chainRunState.stopRequested,
    pinnedSessionId: chainRunState.pinnedSessionId,
    lastError: chainRunState.lastError,
    source: chainRunState.source,
  })
}

const CHAIN_RUN_TERMINAL = new Set(['completed', 'paused', 'failed', 'partial_success'])

/** 循环结束时归档运行清单，并写入逐步完成摘要（若尚未写入） */
function finalizeChainRunArchiveAndSummary() {
  const loaded = loadOrchestrationState()
  let state = loaded?.state
  if (!state) return
  let status = String(state.status || '')
  if (status === 'running' || status === 'retrying') {
    status = 'paused'
    try {
      state = { ...state, status }
      orchestrationChains.syncOrchestrationChainState(state)
    } catch {
      /* ignore */
    }
  }
  if (!CHAIN_RUN_TERMINAL.has(status)) return

  const meta = loadActiveChainMeta()
  const chainId = meta.id || state.runSessionId || 'unknown'
  const runPlan = Array.isArray(state.plan) && state.plan.length ? state.plan : (state.steps || [])
  const endedAt = new Date().toISOString()
  const startedAt = chainRunState.startedAt || endedAt

  if (!chainRunState.archivedRunId && chainId) {
    try {
      const archived = orchestrationChains.archiveChainRun({
        chainId,
        chainName: meta.name || '',
        startedAt,
        endedAt,
        status,
        inputs: state.runInputs,
        steps: runPlan,
        source: chainRunState.source,
        lastError: chainRunState.lastError,
        runSessionId: state.runSessionId,
        runWorkspace: state.runWorkspace,
      })
      if (archived.ok) {
        chainRunState.archivedRunId = archived.run.runId
        appendAppLog(`[chain-run] archived ${archived.run.runId} status=${status}`)
      } else if (archived.error) {
        appendAppLog(`[chain-run] archive skipped: ${archived.error}`)
      }
    } catch (e) {
      appendAppLog(`[chain-run] archive failed: ${e?.message || e}`)
    }
  }

  if (chainRunState.summaryPosted) return
  const pinnedId = chainRunState.pinnedSessionId
  if (!pinnedId) return
  try {
    const disk = loadChatSessionsDisk()
    const sessions = Array.isArray(disk.sessions) ? [...disk.sessions] : []
    const sess = sessions.find((s) => s.id === pinnedId)
    if (!sess) return
    const summary = orchestrationChains.buildChainRunChatSummary(runPlan, {
      status,
      lastError: chainRunState.lastError,
    })
    const hist = [
      ...(Array.isArray(sess.history) ? sess.history : []),
      { role: 'assistant', chainRun: true, content: summary, ts: Date.now() },
    ]
    saveChatSessionsDisk(pinnedId, sessions.map((s) => (s.id === pinnedId ? { ...s, history: hist } : s)))
    chainRunState.summaryPosted = true
  } catch (e) {
    appendAppLog(`[chain-run] summary failed: ${e?.message || e}`)
  }
}

function loadChatSessionsDisk() {
  if (typeof deps.loadChatSessions === 'function') return deps.loadChatSessions()
  return { activeId: 's0', sessions: [] }
}

function countUserMessages(hist) {
  return (Array.isArray(hist) ? hist : []).filter((m) => m?.role === 'user').length
}

function lastUserMessageTs(hist) {
  const h = Array.isArray(hist) ? hist : []
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i]?.role === 'user') return h[i].ts ?? 0
  }
  return 0
}

/** 落盘前合并，避免链式写入覆盖 UI 刚保存的用户消息 */
function mergeSessionsPreferLongerHistory(local, disk) {
  const localById = new Map((Array.isArray(local) ? local : []).map((s) => [s.id, s]))
  const merged = []
  for (const d of Array.isArray(disk) ? disk : []) {
    const l = localById.get(d.id)
    if (!l) {
      merged.push(d)
      continue
    }
    const lHist = Array.isArray(l.history) ? l.history : []
    const dHist = Array.isArray(d.history) ? d.history : []
    const keepLocal =
      lHist.length > dHist.length ||
      countUserMessages(lHist) > countUserMessages(dHist) ||
      (lHist.length === dHist.length && lastUserMessageTs(lHist) >= lastUserMessageTs(dHist))
    merged.push(
      keepLocal
        ? { ...d, ...l, title: d.title || l.title, history: lHist }
        : { ...l, ...d, modelId: d.modelId || l.modelId, history: dHist },
    )
    localById.delete(d.id)
  }
  for (const l of localById.values()) merged.push(l)
  return merged
}

function saveChatSessionsDisk(activeId, sessions) {
  if (typeof deps.saveChatSessions === 'function') {
    const disk = loadChatSessionsDisk()
    const diskSessions = Array.isArray(disk?.sessions) ? disk.sessions : []
    const incoming = Array.isArray(sessions) ? sessions : []
    const mergedSessions = mergeSessionsPreferLongerHistory(incoming, diskSessions)
    const activeByWorkspace =
      disk?.activeByWorkspace && typeof disk.activeByWorkspace === 'object'
        ? { ...disk.activeByWorkspace }
        : {}
    activeByWorkspace[''] = activeId
    const pinned = mergedSessions.find((s) => s.id === activeId) ?? incoming.find((s) => s.id === activeId)
    const wsPath = typeof pinned?.workspacePath === 'string' ? pinned.workspacePath.trim() : ''
    if (wsPath) activeByWorkspace[wsPath] = activeId
    return deps.saveChatSessions({
      activeId,
      activeByWorkspace,
      sessions: mergedSessions,
      composerDrafts: disk?.composerDrafts,
    })
  }
  return { ok: false, error: 'saveChatSessions 不可用' }
}

function loadOrchestrationState() {
  try {
    const { primary, legacy } = orchestrationFile()
    if (!primary) return { ok: false, error: '无任务链路径', state: null }
    if (!fs.existsSync(primary)) {
      if (legacy && fs.existsSync(legacy)) {
        fs.mkdirSync(path.dirname(primary), { recursive: true })
        fs.copyFileSync(legacy, primary)
      } else {
        return { ok: false, error: '无活跃任务链', state: null }
      }
    }
    const activeId = orchestrationChains.getActiveOrchestrationChainId()
    const record = activeId ? orchestrationChains.getOrchestrationChain(activeId) : null
    const state = record?.ok ? record.chain.state : JSON.parse(fs.readFileSync(primary, 'utf8'))
    return { ok: true, state: orchestrationChains.normalizeState(state), error: null }
  } catch (e) {
    return { ok: false, error: e?.message || String(e), state: null }
  }
}

function loadActiveChainMeta() {
  const id = orchestrationChains.getActiveOrchestrationChainId()
  if (!id) return { id: null, name: '', description: '' }
  const record = orchestrationChains.getOrchestrationChain(id)
  return {
    id,
    name: record?.ok ? record.chain.name : '',
    description: record?.ok ? record.chain.description : '',
  }
}

/** 能力解析模块按需加载（ESM），避免 CJS 顶层静态导入 */
let chainCapabilitiesModulePromise = null
function loadChainCapabilitiesModule() {
  if (!chainCapabilitiesModulePromise) {
    chainCapabilitiesModulePromise = import('./chain-capabilities.mjs')
  }
  return chainCapabilitiesModulePromise
}

/** 统一从「当前工作区 + MCP 配置」构建本次运行的能力解析器 */
async function buildChainCapabilities(workspaceDir, settings) {
  const { createChainCapabilities } = await loadChainCapabilitiesModule()
  return createChainCapabilities({
    workspaceDir: workspaceDir || loadWorkspace(),
    mcpConfigPath: settings?.mcpConfigAbsolutePath,
  })
}

function newRequestId() {
  return `chain-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

const CHAIN_RESULT_PREFIX = 'CHAIN_STEP_RESULT:'
/** 链步通则：每步执行时追加一次，模板 instruction 不再重复粘贴 MUST_DO */
const CHAIN_COMMON_RULES =
  '\n\n【链步通则】基于已注入工作区状态作答，禁止伪造不存在文件；' +
  '变更须经 workspace-write JSON（path+content|contents），无围栏不落盘；' +
  '收尾 1～3 句，禁止下一步推销。'
const CHAIN_RESULT_INSTRUCTION =
  CHAIN_COMMON_RULES +
  '\n涉及工作区或 MCP 时，使用已提供的工具取得真实证据；涉及文件变更时，使用 Host 编辑与验证工具。' +
  '最后单独输出一行 CHAIN_STEP_RESULT: {"status":"passed","evidence":"具体完成结果及验收证据"}。' +
  '任何验收未满足、做不到或未验证的情况都用 status 为 failed，并如实写明原因。'

const EMBEDDED_MUST_DO_RE =
  /\n*【1】基于已注入工作区状态作答；禁止伪造不存在文件。\s*\n【2】变更须经[\s\S]*?禁止下一步推销。\s*/g

function stripEmbeddedMustDo(text) {
  return String(text || '')
    .replace(EMBEDDED_MUST_DO_RE, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function readChainStepResult(reply) {
  const display = String(reply || '').trim()
  const lines = display.split(/\r?\n/)
  const prose = lines.filter((line) => !line.trim().startsWith(CHAIN_RESULT_PREFIX)).join('\n').trim()
  const last = lines.at(-1)?.trim() || ''
  if (last.startsWith(CHAIN_RESULT_PREFIX)) {
    try {
      const result = JSON.parse(last.slice(CHAIN_RESULT_PREFIX.length))
      const evidence = typeof result?.evidence === 'string' ? result.evidence.trim() : ''
      if (evidence && ['passed', 'failed'].includes(result.status)) {
        return { status: result.status, evidence, display: prose }
      }
    } catch { /* 无有效验收结果 */ }
  }
  return { status: 'failed', evidence: '步骤没有返回有效的结构化验收结果', display: prose }
}

/** 自动分发候选池：Agent 列表来自用户 ~/.claude/agents，不预设任何具体 Agent。 */
function loadEnabledAgentEntries() {
  const seen = new Set()
  const entries = []
  for (const entry of support.collectAgentMarkdownEntries()) {
    const stem = String(entry?.stem ?? '').trim().replace(/\.md$/i, '')
    if (!stem || seen.has(stem) || entry?.enabled === false) continue
    seen.add(stem)
    entries.push({ ...entry, stem })
  }
  return entries
}

/**
 * 两种执行模式都以「执行任务」作为运行期通用入口：
 * - 链没有声明运行输入时，运行时补一个 task 字段，不写回链定义；
 * - 自动分发必须有任务（规划器要用），固定步骤则允许留空后按原步骤执行；
 * - 已声明 inputSchema 的链保持原字段，向后兼容。
 */
const AUTO_TASK_FIELD = { key: 'task', label: '执行任务', required: true, default: '' }

function resolveChainRunSchema(state, dispatch) {
  const schema = normalizeChainInputSchema(state?.inputSchema)
  if (schema.length) return schema
  return [{ ...AUTO_TASK_FIELD, required: Boolean(dispatch) }]
}

/**
 * 自动分发链如果保存了固定步骤，就把这些步骤当作「流程模板」：
 * Agent 与顺序由用户搭建，规划器只按本次输入补全每一步的任务说明。
 */
function templateStepsOf(state) {
  return Array.isArray(state?.steps)
    ? state.steps.filter((step) => step && step.agentName && step.instruction)
    : []
}

function templateAgentNames(templateSteps) {
  return [...new Set(templateSteps.map((step) => step.agentName))]
}

/** 模板步骤是用户显式指定的 Agent：校验时并入允许范围，并按模板步数放宽上限。 */
function dispatchForTemplate(dispatch, templateSteps) {
  if (!dispatch || !templateSteps.length) return dispatch
  const extra = templateAgentNames(templateSteps)
  return {
    ...dispatch,
    // 候选池为空表示允许任意已启用 Agent；此时不要把模板 Agent 变成新的限制
    ...(dispatch.candidateAgents?.length
      ? { candidateAgents: [...new Set([...dispatch.candidateAgents, ...extra])] }
      : {}),
    maxSteps: Math.max(dispatch.maxSteps || 8, templateSteps.length),
  }
}

/** 每个步骤都要说明本次操作范围，作为逐条确认的依据。 */
function ensureOperationScope(instruction) {
  const text = String(instruction || '').trim()
  if (!text || text.includes('操作范围')) return text
  return (
    `${text}\n\n操作范围：按本步骤任务说明执行，只使用完成该步所需的最小权限；` +
    '需要修改文件或执行命令时先说明范围。'
  )
}

/** 规划器没给出可用说明时，退回模板原文，并把本次输入附到任务里（已有 {key} 则交给执行期替换）。 */
function templateInstructionFallback(templateStep, inputSchema, runInputs) {
  const base = String(templateStep.instruction || '').trim()
  const fields = inputSchema.filter((field) => String(runInputs[field.key] ?? '').trim())
  if (!fields.length) return ensureOperationScope(base)
  if (fields.some((field) => base.includes(`{${field.key}}`))) return ensureOperationScope(base)
  const lines = fields.map((field) => `- ${field.label}（${field.key}）：${runInputs[field.key]}`)
  return ensureOperationScope(`${base}\n\n本次运行输入：\n${lines.join('\n')}`)
}

/** 按模板固定 Agent/顺序/依赖，只采用规划器按位给出的、Agent 对得上的 instruction。 */
function mergeTemplatePlan({ plannedSteps, templateSteps, inputSchema, runInputs }) {
  return templateSteps.map((template, index) => {
    const planned = plannedSteps[index]
    const plannedAgent = String(planned?.agentName ?? planned?.agent ?? '')
      .trim()
      .replace(/\.md$/i, '')
    const plannedInstruction = String(planned?.instruction ?? '').trim()
    const instruction = ensureOperationScope(
      plannedAgent === template.agentName && plannedInstruction
        ? plannedInstruction
        : templateInstructionFallback(template, inputSchema, runInputs),
    )
    return {
      agentName: template.agentName,
      ...(template.taskId ? { taskId: template.taskId } : {}),
      instruction,
      ...(Array.isArray(template.skills) && template.skills.length ? { skills: template.skills } : {}),
      ...(Array.isArray(template.mcps) && template.mcps.length ? { mcps: template.mcps } : {}),
      ...(Array.isArray(template.depends_on) && template.depends_on.length
        ? { depends_on: template.depends_on }
        : {}),
    }
  })
}

/**
 * 固定步骤链的计划校验口径：不限制具体 Agent（预览里可调整），
 * 步数上限按流程规模放宽，避免给固定链增加额外限制。
 */
function planDispatchForFixed(state) {
  const templateSteps = templateStepsOf(state)
  return {
    mode: 'auto',
    candidateAgents: [],
    maxSteps: Math.max(templateSteps.length, 8),
  }
}

/**
 * 固定步骤链的执行计划（确定性，不调用规划模型）：
 * Agent、顺序、依赖都保持用户搭建的流程；只把本次「执行任务」合并进每一步，
 * 并补齐操作范围，供前端逐条确认。
 */
function prepareFixedPlan({ state, inputSchema, runInputs, reuseCompleted = false }) {
  const taskInputs = inputSchema.filter((field) => String(runInputs[field.key] ?? '').trim())
  // 继续执行时按 taskId + Agent 复用已验收步骤的检查点，只重跑未完成/失败步骤
  const priorByKey = new Map()
  if (reuseCompleted) {
    for (const source of [state?.plan, state?.steps]) {
      for (const prior of Array.isArray(source) ? source : []) {
        const agent = String(prior?.agentName ?? '').trim()
        const id = String(prior?.taskId ?? '').trim()
        if (!agent || !id || prior?.execution?.status !== 'passed') continue
        const key = `${agent}::${id}`
        if (!priorByKey.has(key)) priorByKey.set(key, prior)
      }
    }
  }
  return templateStepsOf(state).map((step) => {
    const base = String(step.instruction || '').trim()
    let instruction = substituteChainInputs(base, runInputs)
    // 步骤已经用 {key} 引用了本次输入时不再重复追加
    if (taskInputs.length && !taskInputs.some((field) => base.includes(`{${field.key}}`))) {
      const only = taskInputs[0]
      const lines = taskInputs.length === 1
        ? [
            `本次执行任务：${only.key === 'task' ? '' : `${only.label}：`}${runInputs[only.key]}`,
          ]
        : [
            '本次运行输入：',
            ...taskInputs.map((field) => `- ${field.label}（${field.key}）：${runInputs[field.key]}`),
          ]
      instruction = `${instruction}\n\n${lines.join('\n')}`
    }
    const prior = priorByKey.get(`${step.agentName}::${String(step.taskId ?? '').trim()}`)
    return {
      agentName: step.agentName,
      ...(step.taskId ? { taskId: step.taskId } : {}),
      instruction: ensureOperationScope(instruction),
      ...(Array.isArray(step.skills) && step.skills.length ? { skills: step.skills } : {}),
      ...(Array.isArray(step.mcps) && step.mcps.length ? { mcps: step.mcps } : {}),
      ...(Array.isArray(step.depends_on) && step.depends_on.length
        ? { depends_on: step.depends_on }
        : {}),
      ...(prior
        ? {
            execution: prior.execution,
            ...(prior.runRequestId ? { runRequestId: String(prior.runRequestId) } : {}),
            ...(prior.acceptanceRequestId ? { acceptanceRequestId: String(prior.acceptanceRequestId) } : {}),
          }
        : {}),
    }
  })
}

/**
 * 校验一份执行计划（规划器生成或用户在预览里编辑后确认）。
 * 只允许候选池内已启用的 Agent；taskId 唯一；依赖关系存在且无环；步数不超过链配置上限。
 */
function validateDispatchPlan({ steps, dispatch, agentEntries, capabilities }) {
  const maxSteps = dispatch?.maxSteps || 8
  const list = Array.isArray(steps) ? steps : []
  if (!list.length) return { ok: false, error: '执行计划为空：规划器没有给出可执行步骤' }
  if (list.length > maxSteps) {
    return { ok: false, error: `执行计划包含 ${list.length} 步，超过该链上限 ${maxSteps} 步` }
  }

  const agents = new Map(agentEntries.map((entry) => [entry.stem, entry]))
  const candidates = new Set(dispatch?.candidateAgents || [])
  const taskIds = new Set()
  const normalized = []
  const warnings = []

  for (const raw of list) {
    const item = raw && typeof raw === 'object' ? raw : {}
    const agentName = String(item.agentName ?? item.agent ?? '').trim().replace(/\.md$/i, '')
    const instruction = String(item.instruction ?? '').trim()
    const taskId = String(item.taskId ?? item.task_id ?? '').trim()
    if (!agentName || !instruction) {
      return { ok: false, error: '执行计划存在缺少 Agent 或任务说明的步骤' }
    }
    if (!agents.has(agentName)) {
      return { ok: false, error: `计划中的 Agent「${agentName}」不存在或已停用` }
    }
    if (candidates.size && !candidates.has(agentName)) {
      return { ok: false, error: `计划中的 Agent「${agentName}」不在候选池内` }
    }
    if (taskId && taskIds.has(taskId)) {
      return { ok: false, error: `执行计划包含重复的任务 ID：${taskId}` }
    }
    if (taskId) taskIds.add(taskId)
    const agentSkills = Array.isArray(agents.get(agentName)?.skills)
      ? agents.get(agentName).skills.map(String).map((s) => s.trim()).filter(Boolean)
      : []
    const planSkills = Array.isArray(item.skills)
      ? item.skills.map(String).map((s) => s.trim()).filter(Boolean)
      : []
    const requestedMcps = Array.isArray(item.mcps)
      ? item.mcps.map(String).map((s) => s.trim()).filter(Boolean)
      : []
    // 计划未绑 MCP 时，回填 Agent frontmatter mcps（仍允许显式空数组经校验后保持空）
    const agentMcps = Array.isArray(agents.get(agentName)?.mcps)
      ? agents.get(agentName).mcps.map(String).map((s) => s.trim()).filter(Boolean)
      : []
    const mcpsFromAgent =
      requestedMcps.length === 0 &&
      agentMcps.length &&
      !Object.prototype.hasOwnProperty.call(item, 'mcps')
        ? agentMcps
        : requestedMcps
    let skills = planSkills.length ? planSkills : agentSkills
    let mcps = mcpsFromAgent
    if (capabilities) {
      const skillResolution = capabilities.resolveSkills(agentName, agentSkills, planSkills)
      skills = skillResolution.stems
      for (const missing of skillResolution.missing) {
        warnings.push(`步骤 ${taskId || agentName}：Skill「${missing}」未找到，已跳过`)
      }
      const mcpBinding = capabilities.validateMcpBinding(mcpsFromAgent)
      if (mcpBinding.missing.length) {
        return {
          ok: false,
          error: `步骤 ${taskId || agentName} 绑定了不存在或已禁用的 MCP：${mcpBinding.missing.join('、')}`,
        }
      }
      const mcpResolution = capabilities.resolveMcps(mcpsFromAgent, instruction)
      mcps = mcpResolution.servers
      for (const unknown of mcpResolution.explicitUnknown) {
        warnings.push(`步骤 ${taskId || agentName}：任务里引用的 MCP「${unknown}」未配置或已禁用，已忽略`)
      }
      if (!requestedMcps.length && mcps.length && mcpsFromAgent === agentMcps) {
        warnings.push(`步骤 ${taskId || agentName}：已按 Agent 建议补全 MCP（${mcps.join('、')}）`)
      }
    }
    const execution = item.execution
    const capability = capabilities
      ? capabilities.snapshotStepCapability(
          agentName,
          agentSkills,
          planSkills,
          mcpsFromAgent,
          instruction,
        )
      : null
    normalized.push({
      agentName,
      taskId,
      instruction,
      skills,
      mcps,
      ...(capability ? { capability } : {}),
      ...(Array.isArray(item.depends_on)
        ? { depends_on: [...new Set(item.depends_on.map(String).map((s) => s.trim()).filter(Boolean))] }
        : {}),
      // 继续执行时保留检查点：原运行/验收 requestId 与验收结论
      ...(item.runRequestId ? { runRequestId: String(item.runRequestId) } : {}),
      ...(item.acceptanceRequestId ? { acceptanceRequestId: String(item.acceptanceRequestId) } : {}),
      ...(execution && ['passed', 'failed'].includes(execution.status)
        ? {
            execution: {
              status: execution.status,
              evidence: String(execution.evidence || ''),
              artifacts: Array.isArray(execution.artifacts) ? execution.artifacts.map(String) : [],
              ...(execution.phase === 'acceptance' ? { phase: 'acceptance' } : {}),
              ...(execution.stopReason ? { stopReason: String(execution.stopReason) } : {}),
            },
          }
        : {}),
    })
  }

  // 服务端补齐缺省 taskId 后再校验依赖
  const usedIds = new Set(normalized.map((s) => s.taskId).filter(Boolean))
  normalized.forEach((step, index) => {
    if (step.taskId) return
    let id = `step-${index + 1}`
    while (usedIds.has(id)) id += '-'
    usedIds.add(id)
    step.taskId = id
  })

  const byId = new Map(normalized.map((step) => [step.taskId, step]))
  for (const step of normalized) {
    for (const dep of step.depends_on || []) {
      if (dep === step.taskId) return { ok: false, error: `步骤 ${step.taskId} 不能依赖自身` }
      if (!byId.has(dep)) {
        return { ok: false, error: `步骤 ${step.taskId} 依赖了不存在的任务 ID：${dep}` }
      }
    }
  }
  const visiting = new Set()
  const visited = new Set()
  const hasCycle = (id) => {
    if (visited.has(id)) return false
    if (visiting.has(id)) return true
    visiting.add(id)
    for (const dep of byId.get(id)?.depends_on || []) {
      if (hasCycle(dep)) return true
    }
    visiting.delete(id)
    visited.add(id)
    return false
  }
  for (const id of byId.keys()) {
    if (hasCycle(id)) return { ok: false, error: '执行计划的步骤依赖存在循环' }
  }

  return { ok: true, steps: normalized, warnings }
}

function buildDispatchPlannerPrompt({
  chainName,
  chainDescription,
  inputSchema,
  runInputs,
  dispatch,
  agentEntries,
  templateSteps,
  capabilities,
}) {
  const inputs = inputSchema
    .map((field) => `- ${field.label}（${field.key}）：${runInputs[field.key] ?? ''}`)
    .join('\n')
  const header = [
    `任务链：${chainName || '未命名任务链'}`,
    chainDescription ? `任务链说明：${chainDescription}` : '',
    '本次运行输入：',
    inputs,
  ].filter(Boolean)
  const mcpIds = capabilities?.mcpCatalog?.() ?? []

  if (templateSteps.length) {
    const flow = templateSteps
      .map((step, index) => `${index + 1}. ${step.agentName}：${step.instruction}`)
      .join('\n')
    return [
      '你是任务分发规划器。用户已经搭建了固定流程，你必须在不改动流程结构的前提下，把本次任务分发到这些步骤。',
      ...header,
      '已搭建的流程（Agent、顺序和职责均不可更改）：',
      flow,
      `要求：输出恰好 ${templateSteps.length} 个步骤，顺序与上面流程完全一致；第 N 步的 agentName 必须是第 N 步的 Agent 原文；每个 instruction 要结合本次运行输入，改写成该 Agent 本次要做的具体任务，并保留原步骤职责；每个 instruction 必须包含「任务」与「操作范围」两段，操作范围写明本次允许读取/修改哪些文件、是否可执行命令，只列完成该步所需的最小范围；MCP 权限由流程步骤绑定决定，不得在任务文本里自行声明或扩大；不要增加、删除、合并或调换步骤；taskId 可省略。`,
      '只输出一个 json 代码块，格式：',
      '{"steps":[{"agentName":"<stem>","taskId":"t1","instruction":"<具体任务>"}]}',
      '不要调用工具，不要读写工作区，不要询问用户，不要输出 JSON 以外的解释。',
    ].join('\n')
  }

  const pool = dispatch.candidateAgents.length
    ? agentEntries.filter((entry) => dispatch.candidateAgents.includes(entry.stem))
    : agentEntries
  const PLANNER_DESC_MAX = 100
  const PLANNER_AGENT_MAX = 40
  const PLANNER_TOOL_MAX = 6
  const catalogPool = pool.slice(0, PLANNER_AGENT_MAX)
  const catalog = catalogPool
    .map((entry) => {
      const desc = String(entry.description || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, PLANNER_DESC_MAX)
      const skillResolved = capabilities?.resolveSkills?.(entry.stem, entry.skills || [], [])
      const skillNames = (skillResolved?.skills?.map((skill) => skill.displayName || skill.stem)?.filter(Boolean) ?? [])
        .slice(0, 6)
      const missingSkills = skillResolved?.missing?.length
        ? `；缺失 Skill：${skillResolved.missing.slice(0, 3).join('、')}`
        : ''
      const tools = capabilities?.toolsForAgent?.(entry.stem) || []
      const toolsShown = tools.slice(0, PLANNER_TOOL_MAX)
      const toolsLabel = toolsShown.length
        ? `｜工具：${toolsShown.join('、')}${tools.length > PLANNER_TOOL_MAX ? `等${tools.length}项` : ''}`
        : ''
      const agentMcps = Array.isArray(entry.mcps)
        ? entry.mcps.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 4)
        : []
      const mcpLabel = agentMcps.length ? `｜推荐 MCP：${agentMcps.join('、')}` : ''
      return `- ${entry.stem}（${entry.displayName || entry.stem}）：${desc || '（无描述）'}｜Skill：${
        skillNames.length ? skillNames.join('、') : '未声明'
      }${missingSkills}${toolsLabel}${mcpLabel}`
    })
    .join('\n')
  const catalogNote =
    pool.length > PLANNER_AGENT_MAX
      ? `\n（候选共 ${pool.length} 个，上表仅列前 ${PLANNER_AGENT_MAX} 个；优先从已列 stem 中选。）`
      : ''
  return [
    '你是任务分发规划器。把用户这次要完成的工作拆成可执行步骤，只能从下列 Agent 中选择执行者。',
    ...header,
    '可用 Agent（agentName 必须填写冒号前的 stem 原文）：',
    catalog + catalogNote,
    mcpIds.length
      ? `已启用 MCP（需要时在步骤的 mcps 字段填写名称，只能从这里选择）：${mcpIds.join('、')}`
      : '当前没有已启用的 MCP；步骤的 mcps 留空。',
    `要求：输出 1 到 ${dispatch.maxSteps || 8} 个步骤，按执行顺序排列；每个步骤写清具体、可验收的 instruction，并包含完成任务所需的输入信息；每个 instruction 必须包含「任务」与「操作范围」两段，操作范围写明本次允许读取/修改哪些文件、是否可执行命令，只列完成该步所需的最小范围；MCP 权限写进步骤的 mcps 数组，不要在任务文本里自行声明；taskId 唯一且简短；不要臆造不存在的 Agent；不要把同一件事重复拆给多个 Agent。`,
    '只输出一个 json 代码块，格式：',
    '{"steps":[{"agentName":"<stem>","taskId":"t1","instruction":"<具体任务>","mcps":["<mcp 名称>"]}]}',
    'mcps 可省略；不要调用工具，不要读写工作区，不要询问用户，不要输出 JSON 以外的解释。',
  ].join('\n')
}

/**
 * 用当前会话手选模型生成一次计划（尊重用户模型选择）。
 * 规划回合只读、单轮、无 MCP；计划校验通过后才会进入执行。
 */
async function generateDispatchPlan({
  state,
  chainName,
  chainDescription,
  runInputs,
  pinnedSessionId,
  capabilities,
}) {
  const dispatch = orchestrationChains.normalizeDispatch(state?.dispatch)
  if (!dispatch) return { ok: false, error: '该任务链不是自动分发模式' }
  const inputSchema = resolveChainRunSchema(state, dispatch)

  const agentEntries = loadEnabledAgentEntries()
  const templateSteps = templateStepsOf(state)
  const effectiveDispatch = dispatchForTemplate(dispatch, templateSteps)
  if (templateSteps.length) {
    const enabled = new Set(agentEntries.map((entry) => entry.stem))
    const missing = templateSteps
      .map((step) => step.agentName)
      .filter((name) => !enabled.has(name))
    if (missing.length) {
      return {
        ok: false,
        error: `流程步骤中的 Agent 不存在或已停用：${[...new Set(missing)].join('、')}`,
      }
    }
  } else {
    const pool = dispatch.candidateAgents.length
      ? agentEntries.filter((entry) => dispatch.candidateAgents.includes(entry.stem))
      : agentEntries
    if (!pool.length) {
      return {
        ok: false,
        error: dispatch.candidateAgents.length
          ? '候选 Agent 均不存在或已停用，请检查任务链的候选池'
          : '没有已启用的 Agent，无法生成执行计划',
      }
    }
  }

  const settings = loadChatSettings()
  const disk = loadChatSessionsDisk()
  const sess = (disk.sessions || []).find((session) => session.id === pinnedSessionId)
  if (!sess) return { ok: false, error: '绑定的会话不存在，无法读取规划模型' }

  const rawModelId =
    sess.modelId?.trim() || settings.model?.trim() || settings.localOllamaModel?.trim() || ''
  const modelPools = await loadChatModelPools(settings)
  const selected = await resolveChainStepModel({ settings, sessionModelId: rawModelId, pools: modelPools })
  // 没有可用规划模型时，流程模板仍可确定性地分发任务；无模板的自动编排则无法继续
  if (!selected.ok && !templateSteps.length) {
    return { ok: false, error: selected.error || '无法解析规划模型' }
  }

  let plannedSteps = []
  let plannerNote = selected.ok
    ? ''
    : `无法解析规划模型，按流程模板直接分发：${selected.error || '未知错误'}`

  let res = null
  if (selected.ok) {
    const prompt = buildDispatchPlannerPrompt({
      chainName,
      chainDescription,
      inputSchema,
      runInputs,
      dispatch,
      agentEntries,
      templateSteps,
      capabilities,
    })
    const { runHostAgentLoop } = await import('./host-agent-loop.mjs')
    res = await runHostAgentLoop({
      workspaceRoot: loadWorkspace(),
      userLine: prompt,
      contextAppendix: '',
      model: selected.modelId,
      modelMode: selected.mode,
      requestId: newRequestId(),
      allowWrites: false,
      autoApplyWrites: false,
      readOnlyTurn: true,
      interactionMode: 'ask',
      turnIntent: 'readonly',
      systemConstraint:
        '本回合只做任务规划：禁止调用任何工具，禁止读写工作区，禁止询问用户。只输出计划 JSON。',
      mcpIntentText: '',
      allowedMcpServers: [],
      captureFinalResponse: true,
      maxTurns: 1,
    })
  }
  const text = String(res?.finalResponse || res?.content || '').trim()
  if (!res?.ok) {
    if (!templateSteps.length) {
      return { ok: false, error: res?.error || '规划器调用失败' }
    }
    plannerNote ||= `规划器调用失败，按流程模板直接分发：${res?.error || '未知错误'}`
  } else {
    const parsed = parseDelegationEnvelope(text)
    if (!parsed.ok) {
      if (!templateSteps.length) {
        return { ok: false, error: `规划器未返回有效计划：${parsed.error}` }
      }
      plannerNote = `规划器未返回有效计划，按流程模板直接分发：${parsed.error}`
    } else {
      plannedSteps = normalizeDelegationSteps(parsed.obj).steps
    }
  }

  const stepsForValidation = templateSteps.length
    ? mergeTemplatePlan({ plannedSteps, templateSteps, inputSchema, runInputs })
    : plannedSteps.map((step) => ({
        ...step,
        instruction: ensureOperationScope(step.instruction),
        // delegation 解析器会用「—」占位缺失编号；交给校验器统一生成唯一 taskId
        taskId: /^[—\-\s]*$/.test(String(step.taskId ?? '')) ? '' : step.taskId,
      }))
  if (templateSteps.length && plannedSteps.length !== templateSteps.length) {
    plannerNote ||= `规划器返回 ${plannedSteps.length} 步，与流程模板 ${templateSteps.length} 步不一致，已按模板对齐`
  }
  if (plannerNote) appendAppLog(`[chain-plan] ${plannerNote}`)

  const validated = validateDispatchPlan({
    steps: stepsForValidation,
    dispatch: effectiveDispatch,
    agentEntries,
    capabilities,
  })
  if (!validated.ok) return { ok: false, error: validated.error }
  return {
    ok: true,
    steps: validated.steps,
    model: selected.ok ? `${selected.mode}:${selected.modelId}` : null,
    dispatch: effectiveDispatch,
    warnings: [...(plannerNote ? [plannerNote] : []), ...(validated.warnings ?? [])],
  }
}

async function orchestrationChainLoop() {
  chainRunState.running = true
  chainRunState.stopRequested = false
  chainRunState.lastError = null
  chainRunState.retryCounts = {}
  chainRunState.startedAt = new Date().toISOString()
  chainRunState.summaryPosted = false
  chainRunState.archivedRunId = null
  emitChainRunStatus()

  try {
    const disk0 = loadChatSessionsDisk()
    if (!chainRunState.pinnedSessionId) {
      chainRunState.pinnedSessionId = disk0.activeId || disk0.sessions?.[0]?.id || 's0'
    }
    const settings = loadChatSettings()
    const modelPools = await loadChatModelPools(settings)
    const capabilities = await buildChainCapabilities(
      loadOrchestrationState()?.state?.runWorkspace || loadWorkspace(),
      settings,
    )
    const { startDurableHostAgentRun, getDurableHostAgentRunStatus } = await import('./host-agent-run-manager.mjs')

    while (!chainRunState.stopRequested) {
      const pinnedId = chainRunState.pinnedSessionId
      const disk = loadChatSessionsDisk()
      const sessions = Array.isArray(disk.sessions) ? [...disk.sessions] : []
      const sess = sessions.find((s) => s.id === pinnedId)
      if (!sess) {
        chainRunState.lastError = '绑定的会话不存在，任务链已暂停'
        appendAppLog(`[chain-run] ${chainRunState.lastError}`)
        break
      }

      let hist = Array.isArray(sess.history) ? [...sess.history] : []

      const loaded = loadOrchestrationState()
      // 两种模式都以本次 run 确认过的计划为准；没有计划时（旧入口）退回链定义步骤。
      const runPlan = Array.isArray(loaded.state?.plan) ? loaded.state.plan : []
      const effectiveSteps = runPlan.length ? runPlan : loaded.state?.steps
      if (!loaded.ok || !effectiveSteps?.length) {
        chainRunState.lastError = loaded.error || '无可用任务链'
        appendAppLog(`[chain-run] ${chainRunState.lastError}`)
        break
      }

      const state = loaded.state
      const steps = effectiveSteps ?? []
      // 运行输入只在执行时替换 {key}；链定义文件保持原样，便于下次换输入重跑。
      const runInputs = state.runInputs && typeof state.runInputs === 'object' ? state.runInputs : {}
      if (state.runWorkspace !== loadWorkspace()) {
        chainRunState.lastError = '工作区已切换，任务链已暂停。请切回原工作区继续。'
        state.status = 'paused'
        orchestrationChains.syncOrchestrationChainState(state)
        break
      }

      // 按依赖选择步骤，每步单独提交检查点。
      function stepDone(s) {
        return s?.execution?.status === 'passed'
      }
      function depsMet(s) {
        const deps = Array.isArray(s.depends_on) ? s.depends_on : []
        if (!deps.length) return true
        for (const depId of deps) {
          const dep = steps.find((st) => st.taskId === depId)
          if (!dep || !stepDone(dep)) return false
        }
        return true
      }
      if (new Set(steps.map(step => step.taskId)).size !== steps.length) {
        chainRunState.lastError = '任务链包含重复的任务 ID'
        state.status = 'failed'
        orchestrationChains.syncOrchestrationChainState(state)
        break
      }
      const readySteps = steps.filter((s) => !stepDone(s) && depsMet(s))
      if (!readySteps.length) {
        const allDone = steps.every((s) => stepDone(s))
        if (allDone) {
          appendAppLog('[chain-run] 任务链已全部执行完毕')
          state.status = 'completed'
          state.currentIndex = steps.length
          orchestrationChains.syncOrchestrationChainState(state)
          break
        }
        chainRunState.lastError = '存在未就绪步骤（可能死锁：相互依赖或缺少步骤）'
        state.status = steps.some(stepDone) ? 'partial_success' : 'failed'
        state.currentIndex = steps.filter(stepDone).length
        orchestrationChains.syncOrchestrationChainState(state)
        appendAppLog(`[chain-run] ${chainRunState.lastError}`)
        break
      }

      state.status = 'running'
      state.currentIndex = steps.filter(stepDone).length
      orchestrationChains.syncOrchestrationChainState(state)
      emitChainRunStatus()
      let batchFailed = false
      for (const step of readySteps.slice(0, 1)) {
        const agentName = String(step.agentName ?? '').trim()
        const taskId = String(step.taskId ?? '').trim()
        const instruction = substituteChainInputs(String(step.instruction ?? '').trim(), runInputs)

        if (!agentName || !instruction) {
          chainRunState.lastError = `步骤 ${taskId || '?'} 缺少 agentName 或 instruction`
          appendAppLog(`[chain-run] ${chainRunState.lastError}`)
          batchFailed = true
          break
        }

        const rawModelId =
          sess.modelId?.trim() || settings.model?.trim() || settings.localOllamaModel?.trim() || ''
        const resolvedModel = await resolveChainStepModel({
          settings,
          sessionModelId: rawModelId,
          agentName,
          pools: modelPools,
        })
        if (!resolvedModel.ok) {
          chainRunState.lastError = resolvedModel.error || '无法解析执行模型'
          appendAppLog(`[chain-run] ${chainRunState.lastError}`)
          hist = [
            ...hist,
            {
              role: 'assistant',
              chainRun: true,
              content:
                `任务链步骤 ${taskId || '?'} 无法启动（流程未完成，已暂停）：${chainRunState.lastError}\n` +
                `请在「设置 → 模型与连接」添加模型，或将会话模型从 Auto 改为具体模型后点击「继续执行」。`,
              ts: Date.now(),
              requestError: true,
            },
          ]
          const nextSessions = sessions.map((s) => (s.id === pinnedId ? { ...s, history: hist } : s))
          saveChatSessionsDisk(pinnedId, nextSessions)
          batchFailed = true
          break
        }
        const execModelId = resolvedModel.modelId
        const mode = resolvedModel.mode
        step.model = `${mode}:${execModelId}`

        const workspaceDir = state.runWorkspace
        const agentStemEarly = agentStemFromName(agentName)
        const agentMeta = support.parseAgentMarkdownMeta(
          support.readClaudeAgentMarkdownContent(`${agentStemEarly}.md`) || '',
        )
        const skillResolution = capabilities.resolveSkills(
          agentName,
          agentMeta.skills || [],
          Array.isArray(step.skills) ? step.skills : [],
        )
        const mcpResolution = capabilities.resolveMcps(
          Array.isArray(step.mcps) ? step.mcps : [],
          instruction,
        )
        if (mcpResolution.missing.length) {
          chainRunState.lastError =
            `步骤 ${taskId || '?'} 绑定的 MCP 不存在或已禁用：${mcpResolution.missing.join('、')}。` +
            '请在任务链页修正该步骤的 MCP 绑定后继续。'
          batchFailed = true
          break
        }
        for (const missing of skillResolution.missing) {
          appendAppLog(`[chain-run] step ${taskId} Skill「${missing}」未找到，已跳过`)
        }
        let instructionWithMeta = capabilities.buildHint(instruction, skillResolution, mcpResolution)
        instructionWithMeta = stripEmbeddedMustDo(instructionWithMeta)
        if (workspaceDir) {
          instructionWithMeta = expandChainStepInstructionWithWorkspaceReads(
            instructionWithMeta,
            agentName,
            workspaceDir,
            { taskId },
          )
        }
        const routedExecInstruction = `【任务链步骤】${agentName} · ${taskId}\n${instructionWithMeta}${CHAIN_RESULT_INSTRUCTION}`
        const stepIdx = steps.indexOf(step)
        const stepMarker = `【任务链】第 ${stepIdx + 1}/${steps.length} 步 · ${agentName}`
        const lastMsg = hist.length ? hist[hist.length - 1] : null
        const alreadyAnnounced =
          lastMsg?.role === 'user' && String(lastMsg.content || '').includes(stepMarker)

        if (!alreadyAnnounced) {
          const stepOneLine = instruction.replace(/\s+/g, ' ').trim().slice(0, 160)
          hist = [
            ...hist,
            {
              role: 'user',
              chainRun: true,
              content: `${stepMarker} · ${taskId || '—'}${
                stepOneLine
                  ? `\n${stepOneLine}${instruction.trim().length > 160 ? '…' : ''}`
                  : ''
              }`,
              ts: Date.now(),
            },
          ]
          const nextSessions = sessions.map((s) => (s.id === pinnedId ? { ...s, history: hist } : s))
          saveChatSessionsDisk(pinnedId, nextSessions)
        }

        if (chainRunState.stopRequested) break

        const agentStem = agentStemFromName(agentName)
        const agentMarkdown = support.readClaudeAgentMarkdownContent(`${agentStem}.md`)
        if (agentMarkdown && !support.parseMarkdownEnabled(agentMarkdown)) {
          chainRunState.lastError = `智能体「${agentStem}」已停用`
          batchFailed = true
          break
        }
        appendMemoryEventRow({
          type: 'agent_exec',
          agent: agentStem,
          phase: 'start',
          source: 'chain_step',
          taskId,
          instruction_preview: instruction.slice(0, 240),
        })

        const chainStarted = Date.now()
        const validating = step.execution?.phase === 'acceptance'
        const originalRun = validating ? getDurableHostAgentRunStatus(step.runRequestId) : null
        if (validating && originalRun?.state !== 'succeeded') {
          chainRunState.lastError = '任务链找不到待验收的原运行，步骤已暂停。'
          batchFailed = true
          break
        }
        const stagedWrites = validating ? originalRun.result.deferredWrites || [] : []
        if (stagedWrites.length) {
          const { resolveSafeWorkspacePath } = require('./edit-engine.cjs')
          const pending = stagedWrites.some(({ path: relative, content }) => {
            const absolute = resolveSafeWorkspacePath(workspaceDir, relative, { normalizeModelPaths: false })
            try { return !absolute || fs.readFileSync(absolute, 'utf8') !== content } catch { return true }
          })
          if (pending) {
            chainRunState.lastError = '原步骤仍有待应用的改动，请先审阅并处理原运行中的变更。'
            batchFailed = true
            break
          }
        }
        if (validating && originalRun.result.checkpointId) {
          const { loadWorkspaceCheckpoint, checkWorkspaceCheckpoint } = require('./workspace-checkpoint.cjs')
          const { PROJECT_DATA_DIR } = require('./project-data-path.cjs')
          const checkpoint = loadWorkspaceCheckpoint(PROJECT_DATA_DIR, originalRun.result.checkpointId)
          const checked = checkWorkspaceCheckpoint(checkpoint)
          if (!checked.ok || checkpoint.workspaceRoot !== workspaceDir) {
            chainRunState.lastError = checked.failed.map(({ path: file, error }) => [file, error].filter(Boolean).join(' · '))
              .join('、') || '待验收检查点属于其他工作区'
            batchFailed = true
            break
          }
        }
        const savedRequestId = validating ? step.acceptanceRequestId : step.runRequestId
        const resumeStep = Boolean(savedRequestId)
        const reqId = savedRequestId || newRequestId()
        if (validating) step.acceptanceRequestId = reqId
        else step.runRequestId = reqId
        orchestrationChains.syncOrchestrationChainState(state)
        const priorForApi = hist.map((m) => ({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: String(m.content || ''),
        }))
        // MCP 权限只来自步骤显式绑定 / 任务中明确的 mcp__server__tool，不再由自然语言放开全部 MCP
        const allowedMcpServers = mcpResolution.servers
        if (workspaceDir !== loadWorkspace()) continue
        chainRunState.activeRequestId = reqId
        // 操作范围描述权限边界。任务意图只从用户确认的任务正文读取。
        const taskInstruction = instruction.split(/\n\s*(?:【操作范围】|操作范围\s*[:：])/u, 1)[0].trim()
        const policy = resolveTurnPolicy({
          displayLine: taskInstruction || instruction,
          interactionMode: readWorkspaceInteractionMode(),
        })
        const res = await startDurableHostAgentRun({
          workspaceRoot: workspaceDir,
          priorMessages: priorForApi,
          userLine: validating ? [
            '只验收原步骤。核对当前文件及已留存的工具结果。任何缺失的验收证据必须明确指出。',
            instruction,
            JSON.stringify({
              writtenPaths: [...new Set([...(originalRun.result.writtenPaths || []), ...stagedWrites.map((write) => write.path)])],
              verified: originalRun.result.verified,
              verification: originalRun.progress?.verification,
              commands: originalRun.result.toolTrace?.filter(({ tool }) =>
                tool === 'run_command' || tool === 'run_tests').map(({ detail, exitCode, ok }) => ({ detail, exitCode, ok })),
            }),
            CHAIN_RESULT_INSTRUCTION,
          ].join('\n\n') : routedExecInstruction,
          contextAppendix: agentMarkdown || '',
          model: execModelId,
          modelMode: mode,
          requestId: reqId,
          sessionId: pinnedId,
          allowWrites: !validating && policy.allowWrites,
          autoApplyWrites: !validating && policy.autoApplyWrites,
          requireAppliedWrite: !validating && policy.autoApplyWrites && policy.requireAppliedWrite,
          interactionMode: validating ? 'ask' : policy.interactionMode,
          turnIntent: validating ? 'readonly' : policy.intent,
          ...(validating ? {} : { systemConstraint: policy.systemConstraint }),
          // MCP 权限完全由 allowedMcpServers（计划/步骤绑定）决定，禁止用任务正文猜全量
          mcpIntentText: '',
          allowedMcpServers,
          resumePendingAgentWork: resumeStep,
          captureFinalResponse: true,
        })
        chainRunState.activeRequestId = null

        if (chainRunState.stopRequested || res?.aborted) {
          chainRunState.stopRequested = true
          appendMemoryEventRow({
            type: 'agent_exec',
            agent: agentStem,
            phase: 'end',
            source: 'chain_step',
            taskId,
            aborted: true,
          })
          break
        }

        if (workspaceDir !== loadWorkspace()) {
          chainRunState.stopRequested = true
          chainRunState.lastError = '工作区已切换，任务链已暂停。请切回原工作区继续。'
          break
        }

        // 错误处理 + 自动重试
        if (!res?.ok || res.truncated) {
          step.execution = {
            status: 'failed',
            ...(validating ? { phase: 'acceptance' } : {}),
            artifacts: validating ? step.execution.artifacts : res?.writtenPaths || [],
            evidence: res?.error || '',
            durationMs: Math.max(0, Date.now() - chainStarted),
            ...(res?.execution?.stopReason ? { stopReason: res.execution.stopReason } : {}),
          }
          const errorMsg = res?.error || (res?.truncated ? '达到工具轮次上限' : '未知错误')
          const errorKind = classifyChainError(errorMsg)
          const stepKey = `${agentName}:${taskId}`
          if (!chainRunState.retryCounts) chainRunState.retryCounts = {}
          const attempts = (chainRunState.retryCounts[stepKey] || 0) + 1
          chainRunState.retryCounts[stepKey] = attempts
          chainRunState.lastError = `${errorMsg}（${retryHint(errorKind, attempts)}）`

          if (!['no-progress', 'mcp-outcome-unknown', 'tool-turn-limit', 'verification-unavailable', 'verification-failed'].includes(res?.errorType) &&
              shouldRetry(errorKind) && attempts <= 3) {
            const delay = retryDelayMs(attempts)
            appendAppLog(`[chain-run] step ${taskId} ${retryHint(errorKind, attempts)}，等待 ${delay}ms 后重试`)
            hist = [
              ...hist,
              {
                role: 'assistant',
              chainRun: true,
                content: `【${stepMarker} · ${taskId || '—'}】执行${errorKind === 'timeout' ? '超时' : '异常'}（${retryHint(errorKind, attempts)}），等待 ${Math.round(delay / 1000)}s 后自动重试…`,
                ts: Date.now(),
                requestError: true,
                agentTurn: hostResultPresentation(res || {}, { ok: false }).agentTurn,
              },
            ]
            const nextSessions = sessions.map((s) => (s.id === pinnedId ? { ...s, history: hist } : s))
            saveChatSessionsDisk(pinnedId, nextSessions)
            await new Promise((r) => setTimeout(r, delay))
            continue
          }

          hist = [
            ...hist,
            {
              role: 'assistant',
              chainRun: true,
              content:
                `任务链步骤 ${taskId || '?'} 执行失败（流程未完成，已暂停）：${errorMsg}\n` +
                `错误类型：${retryHint(errorKind, attempts)}\n` +
                `可修复后点击「继续执行」，将从当前退出点继续。`,
              ts: Date.now(),
              requestError: true,
              agentTurn: hostResultPresentation(res || {}, { ok: false }).agentTurn,
            },
          ]
          const nextSessions = sessions.map((s) => (s.id === pinnedId ? { ...s, history: hist } : s))
          saveChatSessionsDisk(pinnedId, nextSessions)
          chainRunState.lastError = `${errorMsg}（${retryHint(errorKind, attempts)}）`
          appendAppLog(`[chain-run] step ${taskId} failed: ${chainRunState.lastError}`)
          appendMemoryEventRow({
            type: 'agent_exec',
            agent: agentStem,
            phase: 'end',
            source: 'chain_step',
            taskId,
            error: chainRunState.lastError,
          })
          batchFailed = true
          break
        }

        let reply = String(res.content || '')
        const acceptance = readChainStepResult(res.finalResponse)
        if (res.deferredWrites?.length) {
          acceptance.status = 'failed'
          acceptance.evidence = '步骤仍有待确认的变更，请审阅并应用后继续验收'
          acceptance.display = reply.split('\n').filter(line => !line.trim().startsWith(CHAIN_RESULT_PREFIX)).join('\n')
        } else if (acceptance.status === 'passed' && policy.requireAppliedWrite && !policy.autoApplyWrites) {
          acceptance.status = 'failed'
          acceptance.evidence = '此步骤需要实际修改文件，当前交互模式未授权自动应用'
        }

        const mergedWritten = [...new Set(validating
          ? [...step.execution.artifacts, ...stagedWrites.map((write) => write.path)]
          : res.writtenPaths || [])]

        if (acceptance.status !== 'passed') {
          step.execution = {
            status: 'failed',
            phase: 'acceptance',
            evidence: acceptance.evidence,
            artifacts: mergedWritten,
            durationMs: Math.max(0, Date.now() - chainStarted),
          }
          // 下次只重新验收。保留原运行和已写文件。
          delete step.acceptanceRequestId
          chainRunState.lastError = acceptance.evidence
          hist.push({
            role: 'assistant',
              chainRun: true,
            ...hostResultPresentation(res, { ok: false, content: acceptance.display || acceptance.evidence }),
            ts: Date.now(),
            requestError: !res.deferredWrites?.length,
            requestErrorDetail: acceptance.evidence,
          })
          saveChatSessionsDisk(pinnedId, sessions.map((s) => s.id === pinnedId ? { ...s, history: hist } : s))
          appendMemoryEventRow({ type: 'agent_exec', agent: agentStem, phase: 'end', source: 'chain_step', taskId, error: acceptance.evidence })
          batchFailed = true
          break
        }
        reply = reply.includes(CHAIN_RESULT_PREFIX)
          ? reply.split('\n').filter(line => !line.trim().startsWith(CHAIN_RESULT_PREFIX)).join('\n').trim()
          : reply
        reply ||= acceptance.evidence

        step.execution = {
          status: 'passed',
          evidence: acceptance.evidence,
          artifacts: mergedWritten,
          durationMs: Math.max(0, Date.now() - chainStarted),
        }
        delete step.acceptanceRequestId
        state.currentIndex = steps.filter(stepDone).length
        orchestrationChains.syncOrchestrationChainState(state)
        chainRunState.lastError = null
        emitChainRunStatus()

        if (mergedWritten.length) {
          appendAppLog(`[chain-run] wrote ${mergedWritten.join(', ')}`)
          try {
            const { updateNodesStatus, STATUS_COMPLETED } = require(path.join(CAD, 'node-status-tracker.js'))
            updateNodesStatus(workspaceDir, mergedWritten, STATUS_COMPLETED, {
              agentName,
              taskId,
              chainStepRef: null,
            })
          } catch (_st) {
            appendAppLog(`[chain-run] 状态追踪失败：${_st?.message || ''}`)
          }
        }
        hist = [
          ...hist,
          {
            role: 'assistant',
              chainRun: true,
            ...hostResultPresentation(res, { content: reply }),
            ts: Date.now(),
            latencyMs: Math.max(0, Date.now() - chainStarted),
          },
        ]
        const nextSessions2 = sessions.map((s) => (s.id === pinnedId ? { ...s, history: hist } : s))
        saveChatSessionsDisk(pinnedId, nextSessions2)

        appendMemoryEventRow({
          type: 'agent_exec',
          agent: agentStem,
          phase: 'end',
          source: 'chain_step',
          taskId,
          latencyMs: Math.max(0, Date.now() - chainStarted),
        })
      }

      if (chainRunState.stopRequested) {
        state.status = 'paused'
        orchestrationChains.syncOrchestrationChainState(state)
        break
      }
      if (batchFailed) {
        const failedStep = readySteps[0]
        failedStep.execution = {
          ...failedStep.execution,
          status: 'failed',
          evidence: chainRunState.lastError || '步骤执行失败',
          artifacts: failedStep.execution?.artifacts || [],
        }
        // 部分完成 → partial_success 或 failed
        const anyCompleted = steps.some(stepDone)
        const endStatus = anyCompleted ? 'partial_success' : 'failed'
        const invalidEnd = validateStateTransition(state.status, endStatus)
        if (!invalidEnd) {
          state.status = endStatus
        }
        state.currentIndex = steps.filter(stepDone).length
        orchestrationChains.syncOrchestrationChainState(state)
        break
      }

      // 更新 chain 状态：修正 completed 和 currentIndex
      state.currentIndex = steps.filter(stepDone).length
      if (state.currentIndex >= steps.length) {
        const invalidDone = validateStateTransition(state.status, 'completed')
        if (!invalidDone) {
          state.status = 'completed'
        }
      }
      orchestrationChains.syncOrchestrationChainState(state)

      const chainDone = state.currentIndex >= steps.length
      if (chainDone) {
        appendAppLog('[chain-run] completed')
        // 完成摘要与运行归档在 finally 统一写入
        // 链全部完成 → 后台更新知识图谱（AST-only，无 API 成本）
        if (state.status === 'completed') {
          const gWorkspace = loadWorkspace()
          if (gWorkspace) {
            // 1. 快照旧图谱（update 之前）
            try {
              const oldGraph = path.join(gWorkspace, 'graphify-out', 'graph.json')
              if (fs.existsSync(oldGraph)) {
                const branchName = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
                  cwd: gWorkspace, encoding: 'utf8', timeout: 5000,
                }).trim()
                const commitHash = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
                  cwd: gWorkspace, encoding: 'utf8', timeout: 5000,
                }).trim()
                const snapDir = path.join(gWorkspace, 'graphify-out', 'snapshots')
                const now = new Date().toISOString().replace(/[:.]/g, '-')
                const snapFile = path.join(snapDir, `${commitHash}_${branchName.replace(/\//g, '_')}_${now}.graph.json`)
                fs.mkdirSync(snapDir, { recursive: true })
                fs.copyFileSync(oldGraph, snapFile)
                appendAppLog(`[chain-run] 图谱快照已保存：${path.basename(snapFile)}`)
              }
            } catch (_s) {
              appendAppLog(`[chain-run] 快照失败：${_s?.message || ''}`)
            }

            // 2. 后台更新知识图谱
            import('./ensure-graphify.mjs').then(({ updateWorkspaceGraphAst }) => updateWorkspaceGraphAst(gWorkspace)).then(result => {
              if (!result.ok) throw new Error(result.error)
              appendAppLog('[chain-run] 知识图谱已更新')
              // 3. 分支存档（基于新图）
              try {
                const branchName = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
                  cwd: gWorkspace, encoding: 'utf8', timeout: 5000,
                }).trim()
                if (branchName) {
                  const safeBranch = branchName.replace(/\//g, '_')
                  const branchDir = path.join(gWorkspace, 'graphify-out', 'branches')
                  fs.mkdirSync(branchDir, { recursive: true })
                  const src = path.join(gWorkspace, 'graphify-out', 'graph.json')
                  const dst = path.join(branchDir, `${safeBranch}.graph.json`)
                  fs.copyFileSync(src, dst)
                  appendAppLog(`[chain-run] 图谱已存档：${branchName}`)
                }
              } catch (_b) {
                appendAppLog(`[chain-run] 分支存档失败：${_b?.message || ''}`)
              }
              // 4. 生成状态着色 HTML
              try {
                const { buildStatusHtml } = require(path.join(CAD, 'build-status-viz.js'))
                const r = buildStatusHtml(gWorkspace)
                if (r.ok) appendAppLog('[chain-run] 状态着色图已生成')
              } catch (_v) { /* 状态图生成失败不阻断 */ }
            }).catch((gErr) => {
              appendAppLog(`[chain-run] 知识图谱更新跳过：${gErr?.message || ''}`)
            })
          }
        }
        break
      }
    }
  } catch (e) {
    chainRunState.lastError = e?.message || String(e)
    appendAppLog(`[chain-run] exception: ${chainRunState.lastError}`)
    try {
      const { state } = loadOrchestrationState()
      if (state?.status === 'running') orchestrationChains.syncOrchestrationChainState({ ...state, status: 'paused' })
      const pinnedId = chainRunState.pinnedSessionId
      const disk = loadChatSessionsDisk()
      const sessions = Array.isArray(disk.sessions) ? [...disk.sessions] : []
      const sess = sessions.find((s) => s.id === pinnedId)
      if (sess) {
        const hist = [
          ...(Array.isArray(sess.history) ? sess.history : []),
          {
            role: 'assistant',
              chainRun: true,
            content:
              `任务链执行异常（流程未完成，已暂停）：${chainRunState.lastError || '未知异常'}\n` +
              `可修复后点击「继续执行」，将从当前退出点继续。`,
            ts: Date.now(),
            requestError: true,
          },
        ]
        const nextSessions = sessions.map((s) => (s.id === pinnedId ? { ...s, history: hist } : s))
        saveChatSessionsDisk(pinnedId, nextSessions)
      }
    } catch {
      /* ignore */
    }
  } finally {
    try {
      finalizeChainRunArchiveAndSummary()
    } catch (e) {
      appendAppLog(`[chain-run] finalize failed: ${e?.message || e}`)
    }
    chainRunState.running = false
    chainRunState.stopRequested = false
    chainRunState.activeRequestId = null
    emitChainRunStatus()
  }
}

function init(dependencies) {
  deps = dependencies
}

function loadWorkspace() {
  return typeof deps.loadWorkspace === 'function' ? deps.loadWorkspace() : null
}

function loadChatSettings() {
  return typeof deps.loadChatSettings === 'function' ? deps.loadChatSettings() : {}
}

async function resolveChainStepModel({ settings, sessionModelId, agentName, pools }) {
  return resolveExecutionModel({
    settings,
    sessionModelId,
    agentBasename: agentName ? `${agentName}.md` : undefined,
    pools,
    readAgentMarkdown: (basename) => support.readClaudeAgentMarkdownContent(basename),
  })
}

function broadcast(channel, detail) {
  if (typeof deps.broadcast === 'function') deps.broadcast(channel, detail)
}

function appendAppLog(message) {
  try {
    const p = deps.appLogFilePath?.()
    const line = `[${new Date().toISOString()}] ${String(message).replace(/\r?\n/g, ' ')}`
    if (p) {
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.appendFileSync(p, `${line}\n`, 'utf8')
    }
    projectLogs.appendLogEntry({ ts: new Date().toISOString(), message: String(message), source: 'app' })
  } catch {
    /* ignore */
  }
}

const { normalizeAgentStem: normalizeAgentStemForExec } = require('./agent-artifact-paths.cjs')

function agentStemFromName(name) {
  const stem = normalizeAgentStemForExec(name)
  if (stem) return stem
  return String(name || '').trim().replace(/\.md$/i, '')
}

function appendMemoryEventRow(obj) {
  const row = { ts: new Date().toISOString(), ...obj, hook: obj.hook ?? 'web-bridge' }
  const dir = path.join(os.homedir(), '.claude', 'memory')
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify(row)}\n`, 'utf8')
  } catch (error) {
    appendAppLog(`[agent-exec] 运行轨迹写入失败：${error?.message || error}`)
  }
  try {
    agentDailyReports.appendAgentDailyActivity(deps.dailyReportsDir?.(), row)
  } catch {
    /* ignore */
  }
  try {
    const reg = agentExecRegistry.recordAgentExec(row)
    if (reg) {
      broadcast('agent-exec:changed', { date: reg.date, stem: reg.entry?.stem, status: reg.entry?.status })
    }
  } catch {
    /* ignore */
  }
  try {
    const preview = String(row.instruction_preview || row.instruction || '').slice(0, 200)
    projectLogs.appendLogEntry({
      ts: row.ts,
      level: 'INFO',
      source: 'event',
      message: `${row.type || row.event || 'event'} · ${row.agent || '?'} · ${preview || row.phase || ''}`.trim(),
      meta: row,
    })
  } catch {
    /* ignore */
  }
  return row
}

function loadScheduledTasks() {
  let list = []
  if (typeof deps.loadScheduledTasks === 'function') {
    list = deps.loadScheduledTasks()
  } else {
    try {
      const p = deps.scheduledTasksPath?.()
      if (p && fs.existsSync(p)) {
        const data = JSON.parse(fs.readFileSync(p, 'utf8'))
        list = Array.isArray(data.tasks) ? data.tasks : Array.isArray(data) ? data : []
      }
    } catch {
      list = []
    }
  }
  return list.map(support.sanitizeScheduledTask).filter(Boolean)
}

function saveScheduledTasksFile(tasks) {
  if (typeof deps.saveScheduledTasks === 'function') {
    deps.saveScheduledTasks(tasks)
    return
  }
  const p = deps.scheduledTasksPath?.()
  if (!p) return
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify({ version: 1, tasks }, null, 2), 'utf8')
}

async function executeScheduledTask(task) {
  if (!task || typeof task !== 'object') return { ok: false, error: '任务不存在' }
  const body =
    (typeof task.payload === 'string' && task.payload.trim()) ||
    (typeof task.name === 'string' && task.name.trim()) ||
    '定时任务'
  if (task.action === 'toast') {
    broadcast('scheduler:toast', { title: task.name || '定时任务', body })
    return { ok: true }
  }
  if (task.action === 'log') {
    appendAppLog(`TASK ${task.name}: ${body}`)
    return { ok: true }
  }
  if (task.action === 'reportAppend') {
    const settings = loadChatSettings()
    const model = settings.model?.trim()
    if (!model) return { ok: false, error: '未配置 Claude Code 模型' }
    const workspaceDir = loadWorkspace()
    const snap = support.gatherWorkspaceExecutionSnapshot(workspaceDir)
    const prompt = [
      '你是项目经理，撰写简短项目进度闪报（简体中文，禁止 Markdown 标题符号）。',
      `【任务说明】${body}`,
      '【工作区快照】',
      snap,
    ].join('\n\n')
    const r = await deps.runClaudeCodePrint({ prompt, model, timeoutMs: 0 })
    if (!r.ok) return { ok: false, error: r.error || 'Claude 执行失败' }
    const dir = deps.dailyReportsDir?.()
    if (dir) {
      fs.mkdirSync(dir, { recursive: true })
      const fp = path.join(dir, `${support.formatLocalYYYYMMDD()}-mcp-agent.md`)
      fs.appendFileSync(fp, `\n\n---\n\n${r.content || ''}\n`, 'utf8')
    }
    return { ok: true }
  }
  return { ok: false, error: `未知 action: ${task.action}` }
}

function persistScheduledTaskRun(taskId, result, ranAt) {
  if (typeof deps.loadScheduledTasks !== 'function' || typeof deps.saveScheduledTasks !== 'function') {
    return
  }
  const list = loadScheduledTasks()
  const next = list.map((t) => {
    if (t.id !== taskId) return t
    return {
      ...t,
      lastRunAt: ranAt,
      lastRunError: result.ok ? '' : String(result.error || '执行失败').slice(0, 500),
    }
  })
  saveScheduledTasksFile(next)
  broadcast('scheduled-tasks:changed', { tasks: next })
}

async function runScheduledTaskWithMeta(task, source) {
  if (!task) return { ok: false, error: '任务不存在' }
  appendAppLog(`INFO scheduler ${source} name="${task.name}" id=${task.id}`)
  const ranAt = Date.now()
  try {
    const result = await executeScheduledTask(task)
    persistScheduledTaskRun(task.id, result, ranAt)
    if (!result.ok) {
      appendAppLog(`WARN scheduler task failed id=${task.id} ${result.error || ''}`)
    }
    return result
  } catch (e) {
    const msg = e?.message || String(e)
    persistScheduledTaskRun(task.id, { ok: false, error: msg }, ranAt)
    appendAppLog(`ERROR scheduler task id=${task.id} ${msg}`)
    return { ok: false, error: msg }
  }
}

function orchestrationFile() {
  const { primary, legacy } = deps.orchestrationChainPath?.() || {}
  return { primary, legacy }
}

/**
 * 读取工作区交互模式（前端写入 .claudecode/interaction-mode.json）。
 * 对齐 Cursor：Ask / Plan / Agent；默认 ask（未落盘文件时不自动改仓）。
 * 旧值 propose/manual → plan。
 */
function readWorkspaceInteractionMode() {
  try {
    const root = loadWorkspace()
    if (!root) return 'ask'
    const fs = require('fs')
    const path = require('path')
    const p = path.join(root, '.claudecode', 'interaction-mode.json')
    if (!fs.existsSync(p)) return 'ask'
    const j = JSON.parse(fs.readFileSync(p, 'utf8'))
    const m = String(j?.mode || '').trim().toLowerCase()
    if (m === 'ask') return 'ask'
    if (m === 'agent') return 'agent'
    if (m === 'plan' || m === 'propose' || m === 'manual') return 'plan'
  } catch {
    /* ignore */
  }
  return 'ask'
}

/**
 * 编排内 workspace-write（Cursor 对齐）：
 * - agent：立即落盘
 * - plan：deferred，供 UI Accept
 * - ask：拒绝落盘（仍返回 pending 供展示剥离）
 * @param {unknown} items
 * @param {'ask'|'plan'|'agent'} [writeMode]
 */
function applyWritesInWorkspace(items, writeMode) {
  const list = Array.isArray(items) ? items : []
  const mode =
    writeMode === 'ask' || writeMode === 'plan' || writeMode === 'agent'
      ? writeMode
      : writeModeFromWorkspace()
  if (mode === 'ask') {
    const pending = []
    for (const it of list) {
      const p = typeof it?.path === 'string' ? it.path.trim().replace(/\\/g, '/') : ''
      if (!p || p.includes('..')) continue
      const contentRaw = it?.content != null ? it.content : it?.contents != null ? it.contents : null
      if (contentRaw == null) continue
      const content = String(contentRaw)
      if (!content.trim()) continue
      pending.push({ path: p, content })
    }
    return {
      ok: false,
      deferred: true,
      written: [],
      pending,
      error: '只读回合禁止写盘',
    }
  }
  if (mode === 'agent') {
  const workspaceDir = loadWorkspace()
    if (workspaceDir && typeof applyWorkspaceWriteFenceItems === 'function') {
      return applyWorkspaceWriteFenceItems(workspaceDir, list)
    }
  }
  // Plan：排队待 Accept / Build，不落盘（对齐 Cursor Plan）
  const pending = []
  for (const it of list) {
    const p = typeof it?.path === 'string' ? it.path.trim().replace(/\\/g, '/') : ''
    if (!p || p.includes('..')) continue
    const contentRaw = it?.content != null ? it.content : it?.contents != null ? it.contents : null
    if (contentRaw == null) continue
    const content = String(contentRaw)
    if (!content.trim()) continue
    pending.push({ path: p, content })
  }
  return {
    ok: true,
    deferred: true,
    written: [],
    pending,
    pendingPaths: pending.map((x) => x.path),
    error: null,
    message: '未落盘：已排队待用户 Accept（Plan）',
  }
}

function appendDeferredWriteFences(content, pendingItems) {
  const list = Array.isArray(pendingItems) ? pendingItems : []
  if (!list.length) return content
  const fences = list
    .map((it) => '```workspace-write\n' + JSON.stringify({ path: it.path, content: it.content }) + '\n```')
    .join('\n\n')
  const base = String(content || '').trimEnd()
  return base ? `${base}\n\n${fences}` : fences
}

/**
 * @param {Array<{ path: string; content: string }>} sessionPending Plan 暂存
 * @param {'ask'|'plan'|'agent'} writeMode
 * @param {string[]} [sessionWritten] Agent 已落盘路径（供前端硬闭环，不必再靠围栏）
 * @param {Array<{ path: string, before?: string, after?: string, isNewFile?: boolean }>} [sessionPatches]
 */
function createTrackingWorkspaceWriter(sessionPending, writeMode, sessionWritten, sessionPatches) {
  const writtenAcc = Array.isArray(sessionWritten) ? sessionWritten : null
  const patchAcc = Array.isArray(sessionPatches) ? sessionPatches : null
  return (items) => {
    const r = applyWritesInWorkspace(items, writeMode)
    if (Array.isArray(r?.pending)) {
      for (const it of r.pending) {
        if (!it?.path) continue
        const i = sessionPending.findIndex((x) => x.path === it.path)
        if (i >= 0) sessionPending[i] = it
        else sessionPending.push(it)
      }
    }
    if (writtenAcc && Array.isArray(r?.written)) {
      for (const p of r.written) {
        const rel = String(p || '')
          .trim()
          .replace(/\\/g, '/')
        if (rel && !writtenAcc.includes(rel)) writtenAcc.push(rel)
      }
    }
    if (patchAcc && Array.isArray(r?.patches)) {
      for (const patch of r.patches) {
        const path = String(patch?.path || '')
          .trim()
          .replace(/\\/g, '/')
        if (!path) continue
        const i = patchAcc.findIndex((x) => x.path === path)
        if (i >= 0) patchAcc[i] = { ...patch, path }
        else patchAcc.push({ ...patch, path })
      }
    }
    return r
  }
}

/** 工作区底栏模式 → 落盘档（无回合策略时）；对齐 Cursor Ask/Plan/Agent */
function writeModeFromWorkspace() {
  const m = readWorkspaceInteractionMode()
  if (m === 'ask') return 'ask'
  if (m === 'plan') return 'plan'
  if (m === 'agent') return 'agent'
  return 'ask'
}

async function runLocalOrch(payload) {
  const settings = loadChatSettings()
  const workspaceRoot = loadWorkspace()
  const requestId = typeof payload?.requestId === 'string' ? payload.requestId.trim() : ''
  /** @type {{ cancelled: boolean; controllers: AbortController[] }} */
  const state = { cancelled: false, controllers: [] }
  if (requestId) activeLocalOrchestrationRequests.set(requestId, state)

  const prior = Array.isArray(payload?.priorMessages) ? payload.priorMessages : []
  const userLineRaw = typeof payload?.userLine === 'string' ? payload.userLine : ''
  const languageSourceLine =
    typeof payload?.languageSourceLine === 'string' && payload.languageSourceLine.trim()
      ? payload.languageSourceLine.trim()
      : userLineRaw
  const interactionModeRaw =
    typeof payload?.interactionMode === 'string' ? payload.interactionMode.trim().toLowerCase() : ''
  const interactionMode =
    interactionModeRaw === 'ask' ||
    interactionModeRaw === 'plan' ||
    interactionModeRaw === 'agent'
      ? interactionModeRaw
      : interactionModeRaw === 'propose' || interactionModeRaw === 'manual'
        ? 'plan'
        : readWorkspaceInteractionMode()
  const namedOverride =
    typeof payload?.agentBasenameOverride === 'string' ? payload.agentBasenameOverride.trim() : ''
  const turnPolicy = resolveTurnPolicy({
    displayLine: languageSourceLine || userLineRaw,
    interactionMode,
    isGeneralTurn:
      !namedOverride ||
      namedOverride === '__general__' ||
      /general|__auto__|^auto$/i.test(namedOverride),
    isNamedAgent: Boolean(namedOverride && namedOverride !== '__general__'),
  })
  // 取更严：前端显式禁写 / 服务端再算一轮意图，任一禁写则禁写
  const allowWrites =
    typeof payload?.allowWrites === 'boolean'
      ? payload.allowWrites && turnPolicy.allowWrites
      : turnPolicy.allowWrites
  const autoApplyWrites =
    typeof payload?.autoApplyWrites === 'boolean'
      ? payload.autoApplyWrites && turnPolicy.autoApplyWrites && allowWrites
      : turnPolicy.autoApplyWrites && allowWrites
  const readOnlyTurn = Boolean(payload?.readOnlyTurn) || !allowWrites
  // 禁写 ≠ 禁工具：明确调用 MCP 时 allowTools 为真，不得因只读改成直聊
  const forceDirectChat =
    Boolean(payload?.forceDirectChat) ||
    turnPolicy.forceDirectChat ||
    (readOnlyTurn && !turnPolicy.allowTools)
  const systemConstraint =
    (typeof payload?.systemConstraint === 'string' && payload.systemConstraint.trim()) ||
    turnPolicy.systemConstraint ||
    ''
  const writeMode = effectiveWriteMode({
    allowWrites,
    autoApplyWrites,
    interactionMode: allowWrites ? interactionMode : 'ask',
  })
  const userAttachments = Array.isArray(payload?.userAttachments) ? payload.userAttachments : []
  let orchestratorModel =
    typeof payload?.orchestratorModel === 'string' ? payload.orchestratorModel.trim() : ''
  const overrideRaw =
    typeof payload?.agentBasenameOverride === 'string' ? payload.agentBasenameOverride.trim() : ''
  const agentBasenameForRead = overrideRaw || settings.localAgentBasename || ''
  const lockedAgentStem = support.stemFromAgentBasenameForOrchestration(agentBasenameForRead)
  const generalOrchStem =
    !lockedAgentStem ||
    lockedAgentStem === '__general__' ||
    lockedAgentStem === 'general' ||
    lockedAgentStem.toLowerCase() === 'auto' ||
    lockedAgentStem.toLowerCase() === '__auto__'
  if (isAutoModelSelection(orchestratorModel)) {
    const pools = await loadChatModelPools(settings)
    const resolved = await resolveExecutionModel({
      settings,
      sessionModelId: orchestratorModel || settings.model,
      agentBasename: generalOrchStem ? undefined : agentBasenameForRead || undefined,
      pools,
      readAgentMarkdown: (basename) => support.readClaudeAgentMarkdownContent(basename),
    })
    if (!resolved.ok) {
      return { ok: false, content: '', error: resolved.error, aborted: false, toolWrittenPaths: [] }
    }
    orchestratorModel = resolved.modelId
  }
  // 通用对话：禁止读入具名 Agent markdown（否则模型会英文复述 Mandatory / 待命）
  const agentMarkdown = generalOrchStem
    ? ''
    : support.readClaudeAgentMarkdownContent(agentBasenameForRead)
  if (!generalOrchStem && agentMarkdown && !support.parseMarkdownEnabled(agentMarkdown)) {
    return {
      ok: false,
      content: '',
      error: '该智能体已停用（frontmatter disabled）',
      aborted: false,
      toolWrittenPaths: [],
    }
  }
  const allowedMcpServers = Array.isArray(payload?.allowedMcpServers)
    ? payload.allowedMcpServers.map((x) => String(x ?? '').trim()).filter(Boolean)
    : undefined
  /** @type {Array<{ path: string; content: string }>} */
  const toolPending = []
  /** @type {string[]} Agent 模式工具已落盘路径（search_replace / write_file / workspace-write） */
  const toolWritten = []
  /** @type {Array<{ path: string, before?: string, after?: string, isNewFile?: boolean }>} */
  const toolPatches = []

  const enriched = await chatImages.enrichUserLineForImages({
    ollamaBase: settings.ollamaBase,
    orchestratorModel,
    visionModelHint: settings.localOllamaModel || '',
    userLine: userLineRaw,
    attachments: userAttachments,
    settings,
  })
  if (enriched.error) {
    return {
      ok: false,
      content: '',
      error: enriched.error,
      aborted: false,
      toolWrittenPaths: [],
    }
  }
  const userLine = enriched.userLine
  if (!forceDirectChat && turnPolicy.allowTools) {
    try {
      if (state.cancelled) return { ok: false, aborted: true, error: '执行已取消' }
      const hostPayload = {
        workspaceRoot, model: orchestratorModel, modelMode: 'local-mcp', userLine,
        priorMessages: prior, requestId, allowedMcpServers,
        contextAppendix: [agentMarkdown, payload.contextAppendix].filter(Boolean).join('\n\n'),
        mcpIntentText: languageSourceLine, turnIntent: turnPolicy.intent, systemConstraint,
        interactionMode, allowWrites: !readOnlyTurn && allowWrites,
        autoApplyWrites: !readOnlyTurn && autoApplyWrites, readOnlyTurn,
        requireAppliedWrite: !readOnlyTurn && autoApplyWrites && turnPolicy.requireAppliedWrite,
        onDelta: requestId ? (content) => broadcast('message_delta', { requestId, content }) : undefined,
        onToolEvent: requestId ? (event) => broadcast('agent_tool_event', { requestId, event }) : undefined,
      }
      // 有 requestId 时统一走持久化运行管理器：任务状态、检查点和恢复记录
      // 与单 Agent / 多 Agent / 任务链共用同一份 host-agent-run 记录。
      const result = requestId
        ? await (await import('./host-agent-run-manager.mjs')).startDurableHostAgentRun({
            ...hostPayload,
            sessionId: typeof payload?.sessionId === 'string' ? payload.sessionId : undefined,
          }, {
            onDelta: (id, content) => broadcast('message_delta', { requestId: id, content }),
            onToolEvent: (id, event) => broadcast('agent_tool_event', { requestId: id, event }),
          })
        : await (await import('./host-agent-loop.mjs')).runHostAgentLoop(hostPayload)
      return {
        ...result,
        ...hostResultPresentation(result),
        toolWrittenPaths: result.writtenPaths || [],
        deferredWritePaths: (result.deferredWrites || []).map(({ path }) => path),
        writeMode,
      }
    } finally {
      if (requestId) activeLocalOrchestrationRequests.delete(requestId)
    }
  }
  const trackWrite = createTrackingWorkspaceWriter(
    toolPending,
    writeMode,
    writeMode === 'agent' ? toolWritten : undefined,
    writeMode === 'agent' ? toolPatches : undefined,
  )

  try {
    const r = await runLocalMcpOrchestration({
      bundledMcpServerJs: support.bundledOllamaMcpServerPath(),
      workspaceRoot: workspaceRoot || undefined,
      ollamaBase: settings.ollamaBase,
      mcpConfigAbsolutePath: settings.mcpConfigAbsolutePath || '',
      orchestratorModel,
      priorMessages: prior
        .filter((x) => x && (x.role === 'user' || x.role === 'assistant'))
        .map((x) => ({
          role: x.role,
          content: typeof x.content === 'string' ? x.content : '',
          attachments: Array.isArray(x.attachments) ? x.attachments : undefined,
        })),
      userLine,
      languageSourceLine,
      readOnlyTurn,
      forceDirectChat,
      systemConstraint,
      interactionMode,
      allowWrites,
      userImages: enriched.images,
      needsVision: Array.isArray(userAttachments) && userAttachments.some((a) => a?.kind === 'image'),
      modelCapabilityOverrides: settings.modelCapabilityOverrides || {},
      agentMarkdown,
      lockedAgentStem,
      allowedMcpServers,
      // 规则/记忆走跨 Agent 上下文，不进 userLine（避免寒暄误判需工具）
      crossAgentContext: [
        buildCrossAgentContextMarkdown({ workspaceRoot }),
        typeof payload?.contextAppendix === 'string' ? payload.contextAppendix.trim() : '',
      ]
        .filter(Boolean)
        .join('\n\n')
        .slice(0, 14_000),
      defaultOllamaModelHint: settings.localOllamaModel || '',
      devMcpOrchDebug: Boolean(settings.devMcpOrchDebug),
      shouldAbort: () => state.cancelled,
      bindAbortController: (ac) => {
        if (ac && typeof ac.abort === 'function') state.controllers.push(ac)
      },
      // 只读/Plan：writer 拒绝或暂存；Agent：真落盘并记入 toolWritten + patches
      applyWorkspaceWriteItems: (items) => workspaceRoot === loadWorkspace()
        ? trackWrite(items)
        : { ok: false, error: '运行中工作区已切换', written: [] },
      onDelta: requestId
        ? (chunk) => {
            broadcast('message_delta', { requestId, content: chunk })
          }
        : undefined,
      onToolEvent: requestId
        ? (event) => {
            broadcast('agent_tool_event', { requestId, event })
          }
        : undefined,
    })
    // 只读：禁止把 deferred 写盘围栏拼回正文（旧前端会解析成 Edit 卡）
    let content =
      writeMode === 'ask'
        ? sanitizeReadonlyOrchContent(r.content ?? '')
        : appendDeferredWriteFences(r.content ?? '', toolPending)
    if (writeMode === 'ask') toolPending.length = 0
    return {
      ok: r.ok,
      content,
      error: r.error ?? null,
      aborted: Boolean(r.aborted),
      orchestrationHints: Array.isArray(r.orchestrationHints) ? r.orchestrationHints : undefined,
      toolWrittenPaths: writeMode === 'agent' ? [...toolWritten] : [],
      filePatches: writeMode === 'agent' ? [...toolPatches] : [],
      deferredWritePaths: writeMode === 'ask' ? [] : toolPending.map((x) => x.path),
      writeMode,
      ...(r.usage && typeof r.usage === 'object' ? { usage: r.usage } : {}),
      ...(r.toolsTrace &&
      typeof r.toolsTrace === 'object' &&
      Array.isArray(r.toolsTrace.offered)
        ? {
            toolsTrace: {
              offered: r.toolsTrace.offered.map((x) => String(x)).filter(Boolean),
              called: Math.max(0, Number(r.toolsTrace.called) || 0),
            },
          }
        : {}),
      // 只读且未进工具环才标直聊；只读工具回合不得改写成直聊
      ...(writeMode === 'ask'
        ? {
            readOnlyTurn: true,
            ...(turnPolicy.forceDirectChat || !turnPolicy.allowTools
              ? { forceDirectChat: true }
              : {}),
          }
        : {}),
    }
  } finally {
    if (requestId) activeLocalOrchestrationRequests.delete(requestId)
  }
}

async function getClaudeCliVersionSnapshot() {
  const cli =
    loadChatSettings().claudeCliPath?.trim() || process.env.WORKBENCH_CLAUDE_CLI || ''
  if (!cli) return { ok: false, versionLine: '', error: '未配置 Claude CLI 路径' }
  try {
    const { stdout } = await execFileAsync(cli, ['--version'], { timeout: 15_000 })
    return { ok: true, versionLine: String(stdout || '').trim() }
  } catch (e) {
    return { ok: false, versionLine: '', error: e?.message || String(e) }
  }
}

async function runWorkspaceSubagent({
  workspaceDir, agentName, instruction, selected, policy, userLine = instruction,
  synthesis, allowedMcpServers, requestId = newRequestId(), sessionId, resume,
}) {
  if (!workspaceDir) return { ok: false, error: '未选择工作区' }
  if (loadWorkspace() !== workspaceDir) return { ok: false, error: '运行中工作区已切换' }
  const agentMarkdown = support.readClaudeAgentMarkdownContent(agentName + '.md') || ''
  if (agentMarkdown && !support.parseMarkdownEnabled(agentMarkdown)) {
    return { ok: false, error: '智能体「' + agentName + '」已停用' }
  }
  const turn = policy || resolveTurnPolicy({
    displayLine: instruction, interactionMode: readWorkspaceInteractionMode(),
    isNamedAgent: true, isGeneralTurn: false,
  })
  const allowWrites = !synthesis && turn.allowWrites
  const run = sessionId
    ? (await import('./host-agent-run-manager.mjs')).startDurableHostAgentRun
    : (await import('./host-agent-loop.mjs')).runHostAgentLoop
  return run({
    workspaceRoot: workspaceDir,
    userLine: buildAgentRoutedInstruction(agentName, userLine, selected.mode),
    contextAppendix: agentMarkdown,
    model: selected.modelId,
    modelMode: selected.mode,
    requestId,
    sessionId,
    mcpIntentText: synthesis ? '' : instruction,
    allowedMcpServers: synthesis ? [] : allowedMcpServers,
    resumePendingAgentWork: resume === true,
    allowWrites,
    autoApplyWrites: allowWrites && turn.autoApplyWrites,
    readOnlyTurn: !allowWrites,
    interactionMode: allowWrites ? turn.interactionMode : 'ask',
    turnIntent: synthesis ? 'readonly' : turn.intent,
    ...(synthesis ? {} : { systemConstraint: turn.systemConstraint }),
    requireAppliedWrite: Boolean(allowWrites && turn.autoApplyWrites && turn.requireAppliedWrite),
  })
}

async function executeWorkspaceFanout({ payload, agents, task, agentTasks, workspaceDir }) {
  if (!workspaceDir) return { ok: false, status: 'failed', outputs: [], error: '未选择工作区' }
  if (payload.workspacePath && path.resolve(payload.workspacePath) !== path.resolve(workspaceDir)) {
    return { ok: false, status: 'failed', outputs: [], error: '请切回并行任务的原工作区后继续' }
  }
  const settings = loadChatSettings()
  const policy = resolveTurnPolicy({
    displayLine: task,
    interactionMode: readWorkspaceInteractionMode(),
    isGeneralTurn: true,
  })
  const selected = await resolveExecutionModel({ settings, sessionModelId: payload.modelId, turnPolicy: policy })
  if (!selected.ok) return { ok: false, status: 'failed', outputs: [], error: selected.error }
  const { executeFanout } = require('./workspace-fanout.cjs')
  const runId = String(payload.runId || '').trim()
  const result = await executeFanout({
    agents,
    task,
    agentTasks,
    needSynthesis: payload.needSynthesis !== false,
    synthesisStem: String(payload.synthesisStem || 'project-manager').trim(),
    serializeBranches: policy.autoApplyWrites,
    runAgent: ({ agentName, instruction, synthesis }) => {
      const durable = Boolean(runId && payload.sessionId)
      const requestId = durable
        ? require('node:crypto').createHash('sha256').update(JSON.stringify([
            workspaceDir, payload.sessionId, runId, agents, task, agentTasks || null,
            agentName, synthesis ? instruction : null,
          ])).digest('hex')
        : newRequestId()
      return runWorkspaceSubagent({
        workspaceDir, agentName, instruction, selected, policy, synthesis, requestId,
        userLine: synthesis ? `【并行执行汇总】\n原任务：${task}\n\n${instruction}\n\n根据各分支的实际结果归纳结论、分歧和未完成事项。` : instruction,
        sessionId: durable ? payload.sessionId : undefined, resume: payload.resume === true,
      })
    },
  })
  const completed = result.outputs.filter((output) => output.ok).length
  appendAppLog(`[parallel-run] ${payload.resume === true ? 'resume' : 'start'} status=${result.status} branches=${completed}/${result.outputs.length}`)
  return result
}

function createHandlers() {
  return {
    'workspace:applyWriteFence': async (args) => {
      const items = Array.isArray(args?.[0]) ? args[0] : []
      const workspaceDir = loadWorkspace()
      if (!workspaceDir) return { ok: false, error: '未选择工作区', written: [] }
      const expectedWorkspace = args?.[1]
      if (expectedWorkspace != null && expectedWorkspace !== workspaceDir) {
        return { ok: false, conflict: true, error: '工作区已切换，未保存文件', written: [] }
      }
      return applyWorkspaceWriteFenceItems(workspaceDir, items, { strictPaths: expectedWorkspace != null })
    },

    'workspace:ingestFromAssistantText': async (args) => {
      const payload = args?.[0] || {}
      const text = typeof payload.text === 'string' ? payload.text : ''
      const workspaceDir = loadWorkspace()
      if (!workspaceDir) return { ok: false, error: '未选择工作区', written: [] }
      if (payload.ensureChainArtifact === true || payload.ensureAgentArtifact === true) {
        return {
          ok: false,
          error: 'ensure*Artifact 已废除：须合法 ```workspace-write``` JSON，禁止默认产物兜底',
          written: [],
          missingWriteFence: true,
        }
      }
      // 仅当调用方显式 applyWrites:true（如用户 Accept / 主动 ingest）才落盘；默认 deferred。
      return ingestTextAndApplyWorkspaceWrite(text, workspaceDir, {
        agentName: payload.agentName,
        taskId: payload.taskId,
        applyWrites: payload.applyWrites === true,
      })
    },

    'workspace:bulkIngestFromHistory': async (args) => {
      const payload = args?.[0] || {}
      const texts = Array.isArray(payload.texts) ? payload.texts : []
      const workspaceDir = loadWorkspace()
      if (!workspaceDir) return { ok: false, error: '未选择工作区', written: [] }
      return bulkIngestAssistantTexts(texts, workspaceDir, {
        agentName: payload.agentName,
      })
    },

    'chat:saveImageAttachments': async (args) => {
      const attachments = Array.isArray(args?.[0]) ? args[0] : []
      const workspaceDir = loadWorkspace()
      if (!workspaceDir) return { ok: false, error: '未选择工作区', paths: [] }
      return chatImages.saveChatImageAttachments(workspaceDir, attachments)
    },

    'chat:enrichUserLineForImages': async (args) => {
      const payload = args?.[0] || {}
      const settings = loadChatSettings()
      const userLine = typeof payload.userLine === 'string' ? payload.userLine : ''
      const attachments = Array.isArray(payload.userAttachments) ? payload.userAttachments : []
      let orchestratorModel =
        typeof payload.orchestratorModel === 'string' ? payload.orchestratorModel.trim() : ''
      if (!orchestratorModel) orchestratorModel = String(settings.model || '').trim()
      return chatImages.enrichUserLineForImages({
        ollamaBase: settings.ollamaBase,
        orchestratorModel,
        visionModelHint: settings.localOllamaModel || '',
        userLine,
        attachments,
      })
    },

    'workspace:detectRunPlan': async (args) => {
      const payload = args?.[0] || {}
      const workspaceDir = loadWorkspace()
      if (!workspaceDir) return { ok: false, error: '未选择工作区' }
      const plan = projectPreview.detectProjectRunPlan(workspaceDir, {
        hint: payload.hint,
        userLine: payload.userLine || payload.hint,
        preferStatic: Boolean(payload.preferStatic),
        preferPython: Boolean(payload.preferPython),
      })
      // 在集成终端运行时需要一条可直接执行的命令（端口提前换成空闲端口）
      if (payload.allocatePort) return projectPreview.prepareTerminalCommand(plan)
      return plan
    },

    // 为「在集成终端运行」的服务挑选用户真正能打开的入口地址（根路径常是 404）
    'workspace:pickLandingUrl': async (args) => {
      const payload = args?.[0] || {}
      const raw = typeof payload.url === 'string' ? payload.url.trim() : ''
      let parsed
      try {
        parsed = new URL(raw)
      } catch {
        return { ok: false, error: 'URL 格式无效' }
      }
      if (!/^https?:$/.test(parsed.protocol)) return { ok: false, error: '仅支持 http/https 地址' }
      const localHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
      if (!localHosts.has(parsed.hostname)) return { ok: false, error: '仅支持本机地址' }
      const base = raw.replace(/\/+$/, '')
      const landing = await projectPreview.pickLandingUrl(base)
      return { ok: true, ...landing }
    },

    // /docs 依赖 cdn.jsdelivr.net；不可达时对话里回退展示 openapi.json 的接口清单
    'workspace:openApiSummary': async (args) => {
      const payload = args?.[0] || {}
      const raw = typeof payload.url === 'string' ? payload.url.trim() : ''
      let parsed
      try {
        parsed = new URL(raw)
      } catch {
        return { ok: false, error: 'URL 格式无效' }
      }
      if (!/^https?:$/.test(parsed.protocol)) return { ok: false, error: '仅支持 http/https 地址' }
      const localHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
      if (!localHosts.has(parsed.hostname)) return { ok: false, error: '仅支持本机地址' }
      return projectPreview.fetchOpenApiSummary(raw.replace(/\/+$/, ''))
    },

    'workspace:startPreview': async (args) => {
      const payload = args?.[0] || {}
      const workspaceDir = loadWorkspace()
      if (!workspaceDir) return { ok: false, error: '未选择工作区' }
      const r = await projectPreview.startProjectPreview(workspaceDir, {
        hint: payload.hint,
        preferStatic: Boolean(payload.preferStatic),
        preferPython: Boolean(payload.preferPython),
        entryRel: typeof payload.entryRel === 'string' ? payload.entryRel : undefined,
      })
      if (r.ok && r.url) {
        broadcast('workspace:preview-changed', { running: true, url: r.url, kind: r.kind })
      }
      return r
    },

    'workspace:stopPreview': async () => {
      await projectPreview.stopPreview()
      broadcast('workspace:preview-changed', { running: false, url: null })
      return { ok: true }
    },

    'workspace:getPreviewStatus': async () => projectPreview.getProjectPreviewStatus(),

    'workspace:getExecutionSnapshot': async () => {
      const workspaceDir = loadWorkspace()
      const text = support.gatherWorkspaceExecutionSnapshot(workspaceDir)
      return { ok: true, text }
    },

    'workspace:listMarkdownFiles': async () => {
      return support.listWorkspaceMarkdownFiles(loadWorkspace())
    },

    'local-orchestration:prompt': async (args) => runLocalOrch(args?.[0]),

    'local-orchestration:abort': async (args) => {
      const id = typeof args?.[0] === 'string' ? args[0].trim() : ''
      const st = id ? activeLocalOrchestrationRequests.get(id) : null
      if (st) {
        st.cancelled = true
        const list = Array.isArray(st.controllers) ? st.controllers : []
        for (const ac of list) {
          try {
            ac.abort()
          } catch {
            /* ignore */
          }
        }
      }
      const host = id && st ? (await import('./host-agent-loop.mjs')).abortHostAgent(id, { source: 'user-stop' }) : null
      return { ok: Boolean(st || host?.ok) }
    },

    'claude-code:runChainStep': async (args) => {
      const payload = args?.[0] || {}
      const step = payload.step || {}
      const agentName = String(step.agentName || '').trim()
      const instruction = String(step.instruction || '').trim()
      if (!agentName || !instruction) {
        return { ok: false, error: '缺少 agentName 或 instruction', output: '' }
      }
      const selected = await resolveExecutionModel({
        settings: loadChatSettings(),
        agentBasename: agentName + '.md',
        readAgentMarkdown: support.readClaudeAgentMarkdownContent,
      })
      if (!selected.ok) return { ok: false, error: selected.error, output: '' }
      const result = await runWorkspaceSubagent({
        workspaceDir: loadWorkspace(), agentName, instruction, selected, allowedMcpServers: step.mcps,
      })
      const { content, agentTurn } = hostResultPresentation(result)
      return { ok: result.ok, output: content, error: result.error, writtenPaths: result.writtenPaths, agentTurn }
    },

    'claude-code:cliUpdate': async () => {
      const before = await getClaudeCliVersionSnapshot()
      const cmd = 'npm install -g @anthropic-ai/claude-code@latest'
      let result = { ok: false, stdout: '', stderr: '' }
      try {
        const { stdout, stderr } = await execFileAsync('npm', ['install', '-g', '@anthropic-ai/claude-code@latest'], {
          timeout: 300_000,
          maxBuffer: 4 * 1024 * 1024,
        })
        result = { ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') }
      } catch (e) {
        result = {
          ok: false,
          stdout: String(e.stdout || ''),
          stderr: String(e.stderr || e.message || ''),
        }
      }
      const after = await getClaudeCliVersionSnapshot()
      const combined = [result.stderr, result.stdout].filter(Boolean).join('\n').trim()
      const combinedLower = combined.toLowerCase()
      const npmSaysUpToDate = /\bup to date\b/.test(combinedLower)
      const vB = (before.versionLine || '').trim()
      const vA = (after.versionLine || '').trim()
      const versionChanged = vB !== vA
      const firstInstall = !vB && vA
      const actuallyUpdated = Boolean(result.ok) && !npmSaysUpToDate && (versionChanged || firstInstall)
      return {
        ok: result.ok,
        actuallyUpdated,
        command: cmd,
        method: 'npm',
        versionBefore: vB,
        versionAfter: vA,
        stdout: result.stdout,
        stderr: result.stderr,
        combined,
      }
    },

    'multi-agent:executeDelegation': async (args) => {
      const payload = args?.[0] || {}
      const workspaceDir = loadWorkspace()
      const raw = payload.delegation && typeof payload.delegation === 'object'
        ? { ok: true, obj: payload.delegation }
        : parseDelegationEnvelope(typeof payload.rawText === 'string' ? payload.rawText : '')
      if (!raw.ok) return { ok: false, error: raw.error, stepResults: [], synthesis: null }
      const normalized = normalizeDelegationSteps(raw.obj)
      if (!normalized.steps.length) {
        return { ok: false, error: 'delegate_to / steps 为空', stepResults: [], synthesis: null }
      }
      const selected = await resolveExecutionModel({
        settings: loadChatSettings(), sessionModelId: payload.orchestratorModel,
      })
      if (!selected.ok) return { ok: false, error: selected.error, stepResults: [], synthesis: null }

      const stepResults = []
      for (const step of normalized.steps) {
        const instruction = buildExecutableDelegationInstruction(step)
        const userLine = workspaceDir ? expandChainStepInstructionWithWorkspaceReads(
          instruction, step.agentName, workspaceDir, { taskId: step.taskId },
        ) : instruction
        const result = await runWorkspaceSubagent({
          workspaceDir, agentName: step.agentName, instruction, userLine, selected, allowedMcpServers: step.mcps,
        })
        const { content, agentTurn } = hostResultPresentation(result)
        stepResults.push({ agentName: step.agentName, taskId: step.taskId, ok: result.ok,
          output: content, error: result.error, agentTurn })
        if (!result.ok) return { ok: false, error: result.error, stepResults, synthesis: null }
      }

      let synthesis = null
      if (normalized.synthesize) {
        const agentName = normalized.synthesizeStem
        const reports = stepResults.map((step) => '### ' + step.agentName + ' · ' + step.taskId + '\n' + step.output)
        const instruction = [...reports, normalized.synthesizeInstruction].join('\n\n')
        const result = await runWorkspaceSubagent({ workspaceDir, agentName, instruction, selected, synthesis: true })
        const { content, agentTurn } = hostResultPresentation(result)
        synthesis = { ok: result.ok, agentName, output: content, error: result.error, agentTurn }
      }
      return { ok: synthesis?.ok !== false, stepResults, synthesis, error: synthesis?.error || null }
    },

    'multi-agent:executeParallel': async (args) => {
      const payload = args?.[0] || {}
      const agents = Array.isArray(payload.agents) ? [...new Set(payload.agents.map(String).map(s => s.trim()).filter(Boolean))] : []
      const task = String(payload?.task || '').trim()
      if (agents.length < 2 || !task) {
        return { ok: false, status: 'failed', error: '需要至少两个不同的 Agent 和一项任务', outputs: [], synthesis: null }
      }
      try {
        return await executeWorkspaceFanout({ payload, agents, task, workspaceDir: loadWorkspace() })
      } catch (e) {
        return { ok: false, status: 'failed', error: e?.message || String(e), outputs: [], synthesis: null }
      }
    },

    /** 图谱驱动并行执行：自动分解社区 → 按 Agent 分配不同指令 → 并行执行 → 汇总 */
    'graph:decomposeAndExecute': async (args) => {
      const { decomposeGraphForParallelTask } = require(path.join(CAD, 'graph-task-decomposer.js'))
      const payload = args?.[0] || {}
      const userTask = String(payload?.task || '').trim()
      const workspaceDir = loadWorkspace()
      if (!userTask) return { ok: false, error: '缺少 task' }
      if (!workspaceDir) return { ok: false, error: '未选择工作区' }

      // Step 1: 分解图谱
      const decomposed = decomposeGraphForParallelTask(workspaceDir, userTask)
      if (!decomposed.ok) {
        return { ok: false, error: decomposed.error || '图谱分解失败', subtasks: [], outputs: [], synthesis: null }
      }

      // Step 2: 构建 per-agent instructions
      /** @type {Record<string, string>} */
      const perAgentTasks = {}
      const agentNames = []
      for (const at of decomposed.agentTasks) {
        agentNames.push(at.agent)
        perAgentTasks[at.agent] = at.instruction
      }

      if (!agentNames.length) {
        return { ok: false, error: '无可执行的 Agent 社区', subtasks: decomposed.subtasks, outputs: [], synthesis: null }
      }

      // Step 3: 并行执行（每个 Agent 拿到不同的社区指令）
      try {
        const result = await executeWorkspaceFanout({
          payload,
          agents: agentNames,
          task: userTask,
          agentTasks: perAgentTasks,
          workspaceDir,
        })

        return {
          ok: result.ok,
          status: result.status,
          error: result.error,
          subtasks: decomposed.subtasks,
          agentTasks: decomposed.agentTasks,
          levels: decomposed.levels,
          hasCycle: decomposed.hasCycle,
          metadata: decomposed.metadata,
          outputs: result.outputs,
          synthesis: result.synthesis,
          totalElapsed: result.totalElapsed,
        }
      } catch (e) {
        return {
          ok: false,
          error: e?.message || String(e),
          subtasks: decomposed.subtasks,
          outputs: [],
          synthesis: null,
          metadata: decomposed.metadata,
        }
      }
    },

    'claudeAgents:listMarkdown': async () => {
      try {
        const { getAgentSkillToolBundle } = await import('./agent-skill-presets.mjs')
        const items = support.collectAgentMarkdownEntries().map((entry) => {
          const stem = String(entry?.stem || '').trim()
          const bundle = stem ? getAgentSkillToolBundle(stem) : null
          const frontSkills = Array.isArray(entry.skills)
            ? entry.skills.map(String).map((s) => s.trim()).filter(Boolean)
            : []
          // 服务端统一解析：frontmatter 优先，否则预设兜底；前端不再各自维护一份映射
          const resolvedSkills = frontSkills.length
            ? frontSkills
            : (bundle?.skillStems || (stem ? [stem] : []))
          return {
            ...entry,
            resolvedSkills,
            tools: bundle?.tools || ['read', 'edit'],
            skillSource: frontSkills.length ? 'frontmatter' : (bundle ? 'preset' : 'stem'),
          }
        })
        return { ok: true, items, error: null }
      } catch (e) {
        return { ok: false, items: [], error: e?.message || String(e) }
      }
    },

    'claudeAgents:readMarkdown': async (args) => {
      const content = support.readClaudeAgentMarkdownContent(args?.[0])
      if (!content) return { ok: false, error: '文件不存在或无效', content: null }
      return { ok: true, content, error: null }
    },

    'claudeSkills:listMarkdown': async () => {
      try {
        return {
          ok: true,
          items: support.collectSkillMarkdownEntries(loadWorkspace()),
          error: null,
        }
      } catch (e) {
        return { ok: false, items: [], error: e?.message || String(e) }
      }
    },

    'claudeSkills:readMarkdown': async (args) => {
      const result = support.readClaudeSkillMarkdownContent(args?.[0], loadWorkspace())
      return { ok: result.ok, error: result.error ?? null, content: result.ok ? result.content : null }
    },

    'claudeSkills:saveMarkdown': async (args) => {
      const body = args?.[0] || {}
      const basename = typeof body.basename === 'string' ? body.basename.trim() : ''
      const content = typeof body.content === 'string' ? body.content : ''
      if (!basename) return { ok: false, error: 'basename 不能为空' }
      const skillsDir = path.resolve(path.join(os.homedir(), '.claude', 'skills'))
      const target = path.resolve(path.join(skillsDir, basename))
      if (path.relative(skillsDir, target).startsWith('..') || !basename.endsWith('.md')) {
        return { ok: false, error: '文件名无效' }
      }
      if (body.createOnly === true && fs.existsSync(target)) {
        return { ok: false, error: `已存在：${basename}` }
      }
      return support.writeClaudeSkillMarkdownContent(basename, content)
    },

    'agents:syncSkillsFromGithub': async (args) => {
      const body = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
      try {
        const { syncAgentSkillsFromGithub } = await import('./agent-skills-github.mjs')
        return await syncAgentSkillsFromGithub(body)
      } catch (e) {
        return { ok: false, error: e?.message || String(e) }
      }
    },

    'claudeDotfiles:readMarkdown': async (args) => {
      const basename = typeof args?.[0] === 'string' ? args[0].trim() : ''
      if (basename !== 'CLAUDE.md') {
        return { ok: false, error: '仅允许 CLAUDE.md', content: null }
      }
      const target = path.join(os.homedir(), '.claude', 'CLAUDE.md')
      try {
        if (!fs.existsSync(target)) return { ok: false, error: '文件不存在', content: null }
        return { ok: true, content: fs.readFileSync(target, 'utf8'), error: null }
      } catch (e) {
        return { ok: false, error: e?.message || String(e), content: null }
      }
    },

    'claude:openUserSubdir': async (args) => {
      const which = typeof args?.[0] === 'string' ? args[0].trim() : ''
      if (!['agents', 'skills'].includes(which)) {
        return { ok: false, error: '仅支持 agents 或 skills' }
      }
      const dir = path.join(os.homedir(), '.claude', which)
      fs.mkdirSync(dir, { recursive: true })
      execFile('open', [dir])
      return { ok: true, path: dir }
    },

    'claudeAgents:createMarkdown': async (args) => {
      let stem = typeof args?.[0] === 'string' ? args[0].trim().replace(/\.md$/i, '') : ''
      if (!stem) {
        const d = new Date()
        const pad = (n) => String(n).padStart(2, '0')
        stem = `new-agent-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
      }
      if (stem.length > 120 || /[/\\]|\.\./.test(stem)) {
        return { ok: false, error: '文件名无效' }
      }
      const agentsDir = path.join(os.homedir(), '.claude', 'agents')
      fs.mkdirSync(agentsDir, { recursive: true })
      const target = path.join(agentsDir, `${stem}.md`)
      if (fs.existsSync(target)) return { ok: false, error: `已存在：${stem}.md` }
      const template = `---
description: 简述该 Agent 的职责。
category: 通用
---

# ${stem}

## 职责

-（待填）
`
      fs.writeFileSync(target, template, 'utf8')
      execFile('open', ['-R', target])
      return { ok: true, stem, basename: `${stem}.md`, fullPath: target }
    },

    'claudeAgents:openMarkdownFile': async (args) => {
      const basename = typeof args?.[0] === 'string' ? args[0].trim() : ''
      if (!basename || !basename.endsWith('.md')) return { ok: false, error: '无效文件名' }
      const target = path.join(os.homedir(), '.claude', 'agents', basename)
      if (!fs.existsSync(target)) return { ok: false, error: '文件不存在' }
      execFile('open', ['-R', target])
      return { ok: true, path: target }
    },

    'claudeAgents:saveMarkdown': async (args) => {
      const body = args?.[0] || {}
      const basename = typeof body.basename === 'string' ? body.basename.trim() : ''
      const content = typeof body.content === 'string' ? body.content : ''
      if (!basename) return { ok: false, error: 'basename 不能为空' }
      const resolved = support.resolveAgentMarkdownWritePath(basename)
      if (!resolved.ok) return resolved
      const exists = fs.existsSync(resolved.target)
      if (!exists && body.createOnly !== false) {
        const agentsDir = path.join(os.homedir(), '.claude', 'agents')
        const rootTarget = path.join(agentsDir, resolved.basename)
        if (fs.existsSync(rootTarget)) {
          return { ok: false, error: `已存在：${resolved.basename}` }
        }
      }
      return support.writeClaudeAgentMarkdownContent(basename, content)
    },

    'claudeAgents:setMarkdownEnabled': async (args) => {
      const body = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
      const basename = typeof body.basename === 'string' ? body.basename.trim() : ''
      if (!basename) return { ok: false, error: 'basename 不能为空' }
      return support.setClaudeAgentMarkdownEnabled(basename, body.enabled !== false)
    },

    'claudeSkills:setMarkdownEnabled': async (args) => {
      const body = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
      const basename = typeof body.basename === 'string' ? body.basename.trim() : ''
      if (!basename) return { ok: false, error: 'basename 不能为空' }
      return support.setClaudeSkillMarkdownEnabled(basename, body.enabled !== false, loadWorkspace())
    },

    'memory:getCrossAgentContextText': async (args) => {
      const payload = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
      const fromArg =
        typeof payload.workspacePath === 'string' ? payload.workspacePath.trim() : ''
      const workspaceRoot = fromArg || loadWorkspace() || null
      return {
      ok: true,
        text: buildCrossAgentContextMarkdown({ workspaceRoot }),
      }
    },

    'memory:appendEvent': async (args) => {
      try {
        const obj = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
        appendMemoryEventRow(obj)
        return { ok: true, error: null }
      } catch (e) {
        return { ok: false, error: e?.message || String(e) }
      }
    },

    'orchestration:loadChain': async () => {
      return loadOrchestrationState()
    },

    'orchestration:advanceChain': async () => {
      return { ok: false, error: '步骤通过验收后由任务链自动推进', state: null }
    },

    'orchestration:saveChain': async (args) => {
      if (chainRunState.running) return { ok: false, error: '请先停止正在执行的任务链' }
      try {
        const state = args?.[0]?.state
        const prev = loadOrchestrationState()
        const inputSchema =
          state?.inputSchema !== undefined
            ? state.inputSchema
            : prev.ok
              ? prev.state?.inputSchema
              : undefined
        const dispatch =
          state?.dispatch !== undefined
            ? state.dispatch
            : prev.ok
              ? prev.state?.dispatch
              : undefined
        const allowAuto = Boolean(orchestrationChains.normalizeDispatch(dispatch))
        if (!state || !Array.isArray(state.steps) || (!state.steps.length && !allowAuto)) {
          return { ok: false, error: 'steps 须为非空数组', path: null, state: null }
        }
        const normalized = orchestrationChains.normalizeState({
          status: 'idle',
          steps: state.steps,
          ...(inputSchema !== undefined ? { inputSchema } : {}),
          ...(dispatch !== undefined ? { dispatch } : {}),
        })
        for (const step of normalized.steps) {
          delete step.execution
          delete step.runRequestId
          delete step.acceptanceRequestId
        }
        const { primary } = orchestrationFile()
        fs.mkdirSync(path.dirname(primary), { recursive: true })
        fs.writeFileSync(primary, JSON.stringify(normalized, null, 2), 'utf8')
        const activeId = orchestrationChains.getActiveOrchestrationChainId()
        if (activeId) {
          orchestrationChains.updateOrchestrationChain(activeId, { state: normalized })
        }
        return { ok: true, path: primary, state: normalized, error: null }
      } catch (e) {
        return { ok: false, error: e?.message || String(e), path: null, state: null }
      }
    },

    'orchestration:clearChain': async () => {
      if (chainRunState.running) return { ok: false, error: '请先停止正在执行的任务链' }
      try {
        const { primary } = orchestrationFile()
        if (primary && fs.existsSync(primary)) fs.unlinkSync(primary)
        return { ok: true, error: null }
      } catch (e) {
        return { ok: false, error: e?.message || String(e) }
      }
    },

    'orchestration:listChains': async () => orchestrationChains.listOrchestrationChains(),

    'orchestration:ensureOfficialChains': async (args) => {
      const payload = args?.[0]
      const r = orchestrationChains.ensureOfficialGenericChains(payload?.items)
      if (r.ok) broadcast('orchestration:chain-status', { kind: 'registry-changed' })
      return r
    },

    'orchestration:listChainsForAgent': async (args) => {
      const stem = String(args?.[0] ?? '').trim()
      return orchestrationChains.listOrchestrationChainsForAgent(stem)
    },

    'orchestration:getChain': async (args) => {
      const id = String(args?.[0]?.id ?? args?.[0] ?? '').trim()
      if (!id) return { ok: false, error: '缺少 id', chain: null }
      return orchestrationChains.getOrchestrationChain(id)
    },

    'orchestration:createChain': async (args) => {
      const payload = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
      const r = orchestrationChains.createOrchestrationChain(payload)
      if (r.ok) broadcast('orchestration:chain-status', { kind: 'registry-changed' })
      return r
    },

    'orchestration:updateChain': async (args) => {
      if (chainRunState.running) return { ok: false, error: '请先停止正在执行的任务链', chain: null }
      const payload = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
      const id = String(payload.id ?? '').trim()
      if (!id) return { ok: false, error: '缺少 id', chain: null }
      const r = orchestrationChains.updateOrchestrationChain(id, payload)
      if (r.ok) broadcast('orchestration:chain-status', { kind: 'registry-changed' })
      return r
    },

    'orchestration:deleteChain': async (args) => {
      if (chainRunState.running) return { ok: false, error: '请先停止正在执行的任务链' }
      const id = String(args?.[0]?.id ?? args?.[0] ?? '').trim()
      if (!id) return { ok: false, error: '缺少 id' }
      const r = orchestrationChains.deleteOrchestrationChain(id)
      if (r.ok) broadcast('orchestration:chain-status', { kind: 'registry-changed' })
      return r
    },

    'orchestration:activateChain': async (args) => {
      if (chainRunState.running) return { ok: false, error: '请先停止正在执行的任务链', state: null }
      const id = String(args?.[0]?.id ?? args?.[0] ?? '').trim()
      if (!id) return { ok: false, error: '缺少 id', state: null }
      const r = orchestrationChains.activateOrchestrationChain(id)
      if (r.ok) broadcast('orchestration:chain-status', { kind: 'activated', id })
      return r
    },

    'orchestration:toggleChainEnabled': async (args) => {
      const payload = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
      const id = String(payload.id ?? '').trim()
      if (!id) return { ok: false, error: '缺少 id', chain: null }
      const r = orchestrationChains.toggleOrchestrationChainEnabled(id, payload.enabled)
      if (r.ok) broadcast('orchestration:chain-status', { kind: 'registry-changed' })
      return r
    },

    /** 服务端后台跑链：RPC 立即返回，切换页签/HMR 不中断 Node 侧执行 */
    'orchestration:startChainRun': async (args) => {
      if (chainRunState.running) {
        return { ok: false, error: '任务链已在服务端执行中', started: false }
      }
      if (chainRunState.planning) {
        return { ok: false, error: '正在生成执行计划，请稍候', started: false }
      }
      const payload = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
      const source = String(payload.source ?? '').trim() || 'unknown'
      const loaded = loadOrchestrationState()
      const state = loaded.state
      const dispatch = loaded.ok ? orchestrationChains.normalizeDispatch(state?.dispatch) : null
      if (!loaded.ok || (!state?.steps?.length && !dispatch)) {
        return { ok: false, started: false, error: loaded.error || '无可用任务链' }
      }
      const workspace = loadWorkspace()
      if (!workspace) return { ok: false, started: false, error: '未选择工作区' }
      if (state.runWorkspace && state.runWorkspace !== workspace) {
        return { ok: false, started: false, error: '请切回此任务链的原工作区后继续' }
      }
      const settings = loadChatSettings()
      const capabilities = await buildChainCapabilities(workspace, settings)
      if (payload.resumeOnly === true && state.runSessionId !== payload.pinnedSessionId) {
        return { ok: false, started: false, error: '当前会话没有可继续的任务链' }
      }
      const schema = resolveChainRunSchema(state, dispatch)
      const providedInputs =
        payload.inputs && typeof payload.inputs === 'object' && !Array.isArray(payload.inputs)
          ? payload.inputs
          : state.runInputs
      const resolvedInputs = resolveChainInputs(schema, providedInputs)
      if (!resolvedInputs.ok) {
        const labels = resolvedInputs.missing.map((key) => {
          const field = schema.find((f) => f.key === key)
          return field?.label && field.label !== key ? `${field.label}（${key}）` : key
        })
        return {
          ok: false,
          started: false,
          error: `请先填写任务链运行输入：${labels.join('、')}`,
          missingInputs: resolvedInputs.missing,
        }
      }
      const disk = loadChatSessionsDisk()
      // 显式传入的会话优先：尊重用户在哪个会话里发起/选择的模型
      const pinned = String(payload.pinnedSessionId ?? '').trim() || state.runSessionId
        || disk.activeId || disk.sessions?.[0]?.id
      if (!disk.sessions?.some(session => session.id === pinned)) {
        return { ok: false, started: false, error: '绑定的会话不存在，无法读取此任务链的上下文' }
      }

      let planSteps = null
      let reusedPlan = false
      const agentEntries = loadEnabledAgentEntries()
      // 自动分发沿用候选池/模板校验；固定链允许在预览里调整 Agent，不额外限制
      const planDispatch = dispatch
        ? dispatchForTemplate(dispatch, templateStepsOf(state))
        : planDispatchForFixed(state)
      if (Array.isArray(payload.plan) && payload.plan.length) {
        const checked = validateDispatchPlan({
          steps: payload.plan,
          dispatch: planDispatch,
          agentEntries,
          capabilities,
        })
        if (!checked.ok) return { ok: false, started: false, error: checked.error }
        planSteps = checked.steps
        for (const warning of checked.warnings ?? []) appendAppLog(`[chain-run] ${warning}`)
      } else if (
        Array.isArray(state.plan) &&
        state.plan.length &&
        payload.replan !== true &&
        // 固定链只在「继续执行」时复用上次计划，避免自动化入口误跑旧任务
        (dispatch || payload.resumeOnly === true)
      ) {
        const checked = validateDispatchPlan({
          steps: state.plan,
          dispatch: planDispatch,
          agentEntries,
          capabilities,
        })
        if (!checked.ok) return { ok: false, started: false, error: checked.error }
        planSteps = checked.steps
        reusedPlan = true
        for (const warning of checked.warnings ?? []) appendAppLog(`[chain-run] ${warning}`)
      } else if (payload.autoPlan === true) {
        if (dispatch) {
          chainRunState.planning = true
          try {
            const generated = await generateDispatchPlan({
              state,
              chainName: loadActiveChainMeta().name,
              chainDescription: loadActiveChainMeta().description,
              runInputs: resolvedInputs.values,
              pinnedSessionId: pinned,
              capabilities,
            })
            if (!generated.ok) {
              return { ok: false, started: false, error: generated.error }
            }
            planSteps = generated.steps
            for (const warning of generated.warnings ?? []) appendAppLog(`[chain-run] ${warning}`)
          } finally {
            chainRunState.planning = false
          }
        } else {
          // 固定链：确定性合并本次「执行任务」，不调用规划模型
          if (!state.steps.length) {
            return { ok: false, started: false, error: '无可用任务链' }
          }
          const checked = validateDispatchPlan({
            steps: prepareFixedPlan({
              state,
              inputSchema: schema,
              runInputs: resolvedInputs.values,
              reuseCompleted: payload.reuseCompleted === true,
            }),
            dispatch: planDispatch,
            agentEntries,
            capabilities,
          })
          if (!checked.ok) return { ok: false, started: false, error: checked.error }
          planSteps = checked.steps
          for (const warning of checked.warnings ?? []) appendAppLog(`[chain-run] ${warning}`)
        }
      } else if (dispatch) {
        return {
          ok: false,
          started: false,
          error: '自动分发任务链需要先生成执行计划：请在任务链页预览确认，或让入口携带 autoPlan',
        }
      } else if (!state.steps.length) {
        return { ok: false, started: false, error: '无可用任务链' }
      } else if (
        payload.resumeOnly === true ||
        ['paused', 'failed', 'partial_success'].includes(String(state.status || ''))
      ) {
        // 续跑旧固定链：允许按定义步骤上的检查点继续，不强制重生计划
        planSteps = null
      } else {
        return {
          ok: false,
          started: false,
          error: '任务链需要先生成执行计划：请在任务链页预览确认，或让入口携带 plan / autoPlan',
        }
      }

      if (planSteps && !planSteps.length) {
        return { ok: false, started: false, error: '执行计划为空，未启动任务链' }
      }

      const effectiveSteps = planSteps ?? state.steps
      if (effectiveSteps.every((step) => step.execution?.status === 'passed')) {
        // 仅当复用的是已有计划/已有步骤时才算完成；新计划没有执行痕迹
        if (!dispatch || reusedPlan) {
          return { ok: true, started: false, completed: true, error: null }
        }
      }

      orchestrationChains.syncOrchestrationChainState({
        ...state,
        runWorkspace: workspace,
        runSessionId: pinned,
        runInputs: resolvedInputs.values,
        // 计划属于本次 run，不写回链定义；旧入口直接跑固定步骤时清掉残留旧计划
        plan: planSteps ?? undefined,
      })
      chainRunState.pinnedSessionId = pinned
      chainRunState.source = source
      appendAppLog(
        `[chain-run] start source=${source} inputs=${Object.keys(resolvedInputs.values).join(',') || '—'}` +
          (planSteps ? ` plan=${planSteps.length}${reusedPlan ? '(reuse)' : ''}` : ''),
      )
      void orchestrationChainLoop()
      return { ok: true, started: true, error: null }
    },

    /** 生成本次执行计划供前端预览/编辑（固定链为确定性合并）；确认执行时才写入活跃链 */
    'orchestration:planChainRun': async (args) => {
      if (chainRunState.running) {
        return { ok: false, steps: [], error: '任务链正在执行中' }
      }
      if (chainRunState.planning) {
        return { ok: false, steps: [], error: '正在生成执行计划，请稍候' }
      }
      const payload = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
      const loaded = loadOrchestrationState()
      if (!loaded.ok || !loaded.state) {
        return { ok: false, steps: [], error: loaded.error || '无可用任务链' }
      }
      const state = loaded.state
      const dispatch = orchestrationChains.normalizeDispatch(state.dispatch)
      if (!dispatch && !templateStepsOf(state).length) {
        return { ok: false, steps: [], error: '当前任务链没有可执行的步骤' }
      }
      const workspace = loadWorkspace()
      if (!workspace) return { ok: false, steps: [], error: '未选择工作区' }
      if (state.runWorkspace && state.runWorkspace !== workspace) {
        return { ok: false, steps: [], error: '请切回此任务链的原工作区后再生成计划' }
      }
      const settings = loadChatSettings()
      const capabilities = await buildChainCapabilities(workspace, settings)
      const schema = resolveChainRunSchema(state, dispatch)
      const resolvedInputs = resolveChainInputs(schema, payload.inputs ?? state.runInputs)
      if (!resolvedInputs.ok) {
        const labels = resolvedInputs.missing.map((key) => {
          const field = schema.find((f) => f.key === key)
          return field?.label && field.label !== key ? `${field.label}（${key}）` : key
        })
        return {
          ok: false,
          steps: [],
          error: `请先填写任务链运行输入：${labels.join('、')}`,
          missingInputs: resolvedInputs.missing,
        }
      }
      const disk = loadChatSessionsDisk()
      const pinned = String(payload.pinnedSessionId ?? '').trim() || state.runSessionId
        || disk.activeId || disk.sessions?.[0]?.id
      if (!disk.sessions?.some(session => session.id === pinned)) {
        return { ok: false, steps: [], error: '绑定的会话不存在，无法读取规划模型' }
      }
      chainRunState.planning = true
      try {
        let steps = []
        let model = null
        const warnings = []
        if (dispatch) {
          const generated = await generateDispatchPlan({
            state,
            chainName: loadActiveChainMeta().name,
            chainDescription: loadActiveChainMeta().description,
            runInputs: resolvedInputs.values,
            pinnedSessionId: pinned,
            capabilities,
          })
          if (!generated.ok) return { ok: false, steps: [], error: generated.error }
          steps = generated.steps
          model = generated.model || null
          if (generated.warnings?.length) warnings.push(...generated.warnings)
        } else {
          // 固定链：按用户搭建的流程确定性合并本次任务，同样进入逐条确认
          const checked = validateDispatchPlan({
            steps: prepareFixedPlan({
              state,
              inputSchema: schema,
              runInputs: resolvedInputs.values,
              reuseCompleted: payload.reuseCompleted === true,
            }),
            dispatch: planDispatchForFixed(state),
            agentEntries: loadEnabledAgentEntries(),
            capabilities,
          })
          if (!checked.ok) return { ok: false, steps: [], error: checked.error }
          steps = checked.steps
          if (checked.warnings?.length) warnings.push(...checked.warnings)
        }
        // 预览时给出每一步实际会用的模型（执行时仍以同一套路由规则为准）
        try {
          const modelPools = await loadChatModelPools(settings)
          const sess = disk.sessions.find((session) => session.id === pinned)
          const rawModelId =
            sess?.modelId?.trim() || settings.model?.trim() || settings.localOllamaModel?.trim() || ''
          for (const step of steps) {
            const resolved = await resolveChainStepModel({
              settings,
              sessionModelId: rawModelId,
              agentName: step.agentName,
              pools: modelPools,
            })
            step.model = resolved.ok ? `${resolved.mode}:${resolved.modelId}` : null
          }
        } catch (e) {
          warnings.push(`模型预览失败：${e?.message || String(e)}`)
        }
        appendAppLog(`[chain-run] plan steps=${steps.length} model=${model || '—'}`)
        // 聊天等入口：把草稿计划写入活跃链状态，供任务链页打开确认（不启动执行）
        const draftSource = String(payload.source || '')
        if (
          payload.persistDraft === true ||
          draftSource === 'chat-command' ||
          draftSource === 'chat-quick-trigger' ||
          draftSource === 'wbs-sync'
        ) {
          orchestrationChains.syncOrchestrationChainState({
            ...state,
            runWorkspace: workspace,
            runSessionId: pinned,
            runInputs: resolvedInputs.values,
            plan: steps,
            status: 'idle',
          })
        }
        return {
          ok: true,
          steps,
          pinnedSessionId: pinned,
          inputs: resolvedInputs.values,
          model,
          warnings,
          error: null,
        }
      } finally {
        chainRunState.planning = false
      }
    },

    'orchestration:stopChainRun': async () => {
      chainRunState.stopRequested = true
      const id = chainRunState.activeRequestId
      if (id) {
        const st = activeLocalOrchestrationRequests.get(id)
        if (st) {
          st.cancelled = true
          for (const ac of Array.isArray(st.controllers) ? st.controllers : []) {
            try {
              ac.abort()
            } catch {
              /* ignore */
            }
          }
        }
        if (typeof deps.abortClaudeCode === 'function') {
          deps.abortClaudeCode(id)
        }
        const { abortDurableHostAgentRun } = await import('./host-agent-run-manager.mjs')
        abortDurableHostAgentRun(id, { source: 'chain-stop' })
      }
      emitChainRunStatus()
      return { ok: true }
    },

    'orchestration:getChainRunStatus': async () => ({
      ok: true,
      running: chainRunState.running,
      stopRequested: chainRunState.stopRequested,
      pinnedSessionId: chainRunState.pinnedSessionId,
      lastError: chainRunState.lastError,
      source: chainRunState.source,
      activeChainId: orchestrationChains.getActiveOrchestrationChainId(),
    }),

    /** 最近若干次链运行归档（清单摘要，默认最多 20 条） */
    'orchestration:listChainRuns': async (args) => {
      const payload = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
      const chainId = String(payload.chainId ?? args?.[0] ?? '').trim()
      if (!chainId) return { ok: false, error: '缺少 chainId', items: [] }
      return orchestrationChains.listChainRuns(chainId, { limit: payload.limit })
    },

    /** 读取单次链运行完整清单 */
    'orchestration:getChainRun': async (args) => {
      const payload = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
      const chainId = String(payload.chainId ?? '').trim()
      const runId = String(payload.runId ?? '').trim()
      if (!chainId || !runId) return { ok: false, error: '缺少 chainId 或 runId', run: null }
      return orchestrationChains.getChainRun(chainId, runId)
    },

    'scheduled-tasks:get': async () => ({ ok: true, tasks: loadScheduledTasks() }),

    'scheduled-tasks:save': async (args) => {
      try {
        const existing = loadScheduledTasks()
        const prevById = new Map(existing.map((t) => [t.id, t]))
        const list = Array.isArray(args?.[0]) ? args[0] : []
        const tasks = list
          .map((raw) => {
            const t = support.sanitizeScheduledTask(raw)
            if (!t) return null
            const prev = prevById.get(t.id)
            if (prev) {
              const scheduleChanged =
                prev.scheduleType !== t.scheduleType ||
                prev.intervalMinutes !== t.intervalMinutes ||
                prev.dailyTime !== t.dailyTime
              if (scheduleChanged) {
                t.lastRunAt = null
                t.lastRunError = ''
              } else if (raw.lastRunAt === undefined && prev.lastRunAt) {
                t.lastRunAt = prev.lastRunAt
                t.lastRunError = prev.lastRunError || ''
              }
            }
            return t
          })
          .filter(Boolean)
        saveScheduledTasksFile(tasks)
        broadcast('scheduled-tasks:changed', { tasks: loadScheduledTasks() })
        return { ok: true, tasks: loadScheduledTasks() }
      } catch (e) {
        return { ok: false, error: e?.message || String(e), tasks: loadScheduledTasks() }
      }
    },

    'scheduled-tasks:runNow': async (args) => {
      const tid = typeof args?.[0] === 'string' ? args[0].trim() : ''
      if (!tid) return { ok: false, error: '缺少任务 id' }
      const task = loadScheduledTasks().find((t) => t.id === tid)
      if (!task) return { ok: false, error: '任务不存在' }
      return runScheduledTaskWithMeta(task, 'runNow')
    },

    'logs:readTail': async (args) => {
      const opts = args?.[0] || {}
      const maxLines =
        typeof opts.maxLines === 'number' && opts.maxLines > 0 ? Math.min(2000, opts.maxLines) : 400
      const maxBytes =
        typeof opts.maxBytes === 'number' && opts.maxBytes > 0 ? Math.min(500_000, opts.maxBytes) : 120_000
      const source = typeof opts.source === 'string' ? opts.source : 'app'
      if (source === 'agentTurns') {
        return projectLogs.readAgentTurnTrends({ limit: maxLines })
      }
      if (source === 'claudeEvents') {
        return support.readTextFileTail(
          support.claudeMemoryEventsPath(),
          Math.min(2000, maxLines),
          Math.min(800_000, maxBytes),
          '（无 events.jsonl）',
        )
      }
      if (source === 'claudeDebugLatest') {
        const p = path.join(os.homedir(), '.claude', 'debug', 'latest')
        let resolved = p
        try {
          resolved = fs.realpathSync(p)
        } catch {
          /* use p */
        }
        const r = support.readTextFileTail(resolved, maxLines, Math.min(1_000_000, maxBytes), '（无 debug/latest）')
        if (r.ok) r.content = `[Claude debug]\n\n${r.content}`
        return r
      }
      if (source === 'claudeHistoryJsonl') {
        return support.readTextFileTail(
          path.join(os.homedir(), '.claude', 'history.jsonl'),
          maxLines,
          Math.min(600_000, maxBytes),
          '（无 history.jsonl）',
        )
      }
      if (source === 'claudeLibraryLogs') {
        const logsDir = path.join(os.homedir(), 'Library', 'Logs', 'Claude')
        let latest = ''
        try {
          if (fs.existsSync(logsDir)) {
            const files = fs
              .readdirSync(logsDir)
              .filter((n) => n.endsWith('.log'))
              .map((n) => ({ n, m: fs.statSync(path.join(logsDir, n)).mtimeMs }))
              .sort((a, b) => b.m - a.m)
            latest = files[0] ? path.join(logsDir, files[0].n) : ''
          }
        } catch {
          latest = ''
        }
        if (!latest) {
          return { ok: true, content: '（未找到 ~/Library/Logs/Claude/*.log）', lines: 0 }
        }
        const r = support.readTextFileTail(latest, maxLines, Math.min(800_000, maxBytes), '（空）')
        if (r.ok) r.content = `[Claude Desktop · ${path.basename(latest)}]\n\n${r.content}`
        return r
      }
      const appPath = deps.appLogFilePath?.()
      const dbR = projectLogs.readLogTail({ source: 'app', maxLines, maxBytes })
      if (dbR.ok && dbR.content?.trim()) return dbR
      return support.readTextFileTail(appPath || '', maxLines, maxBytes, '（暂无应用日志）')
    },

    'logs:overviewSnapshot': async () => {
      const appPath = deps.appLogFilePath?.()
      return agentDailyReports.logsOverviewSnapshot(appPath || '', support.claudeMemoryEventsPath())
    },

    'logs:clear': async () => {
      try {
        const p = deps.appLogFilePath?.()
        if (p && fs.existsSync(p)) fs.unlinkSync(p)
        projectLogs.clearAppLogs()
        appendAppLog('INFO logs cleared')
        return { ok: true }
      } catch (e) {
        return { ok: false, error: e?.message || String(e) }
      }
    },

    /** 前端回合审计等：写入 log_entries（禁止各处私自写盘日志文件） */
    'logs:append': async (args) => {
      const opts = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
      const message = String(opts.message || '').trim()
      if (!message) return { ok: false, error: 'message 为空' }
      const level = typeof opts.level === 'string' ? opts.level : 'INFO'
      const source = typeof opts.source === 'string' ? opts.source : 'app'
      const r = projectLogs.appendLogEntry({
        ts: new Date().toISOString(),
        level,
        source,
        message: message.slice(0, 8000),
        meta: opts.meta != null ? opts.meta : undefined,
      })
      if (r.ok && source === 'app') {
        try {
          const p = deps.appLogFilePath?.()
          if (p) {
            fs.mkdirSync(path.dirname(p), { recursive: true })
            fs.appendFileSync(
              p,
              `[${new Date().toISOString()}] ${level} ${message.replace(/\r?\n/g, ' ')}\n`,
              'utf8',
            )
          }
        } catch {
          /* DB 已写入即可 */
        }
      }
      return r
    },

    'daily-reports:list': async () => {
      try {
        const dir = deps.dailyReportsDir?.()
        if (!dir || !fs.existsSync(dir)) return { ok: true, files: [] }
        const files = fs
          .readdirSync(dir)
          .filter((n) => n.endsWith('.md'))
          .sort()
          .reverse()
        return { ok: true, files }
      } catch (e) {
        return { ok: false, files: [], error: e?.message || String(e) }
      }
    },

    'daily-reports:get': async (args) => {
      const date =
        typeof args?.[0] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args[0].trim())
          ? args[0].trim()
          : support.formatLocalYYYYMMDD()
      const fp = path.join(deps.dailyReportsDir?.() || '', `${date}-mcp-agent.md`)
      if (!fs.existsSync(fp)) return { ok: true, date, content: '', missing: true }
      return { ok: true, date, content: fs.readFileSync(fp, 'utf8'), missing: false }
    },

    'daily-reports:save': async (args) => {
      const payload = args?.[0] || {}
      const date =
        typeof payload.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(payload.date.trim())
          ? payload.date.trim()
          : support.formatLocalYYYYMMDD()
      const content = typeof payload.content === 'string' ? payload.content : ''
      const dir = deps.dailyReportsDir?.()
      if (!dir) return { ok: false, error: '日报目录未配置' }
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, `${date}-mcp-agent.md`), content, 'utf8')
      return { ok: true, date, path: path.join(dir, `${date}-mcp-agent.md`) }
    },

    'daily-reports:template': async () => {
      const d = support.formatLocalYYYYMMDD()
      return {
        ok: true,
        content: `# 项目日报 · ${d}\n\n## 进度概览\n\n## 风险与阻塞\n\n## 明日计划\n`,
      }
    },

    'agent-daily-reports:listDates': async () => {
      try {
        const dir = deps.dailyReportsDir?.()
        const dates = agentDailyReports.listAgentDailyReportDates(dir || '')
        return { ok: true, dates }
      } catch (e) {
        return { ok: false, dates: [], error: e?.message || String(e) }
      }
    },

    'agent-daily-reports:listAgents': async (args) => {
      const date =
        typeof args?.[0] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args[0].trim())
          ? args[0].trim()
          : support.formatLocalYYYYMMDD()
      try {
        const dir = deps.dailyReportsDir?.()
        const stems = agentDailyReports.listAgentStemsForDate(dir || '', date)
        return { ok: true, date, stems }
      } catch (e) {
        return { ok: false, date, stems: [], error: e?.message || String(e) }
      }
    },

    'agent-daily-reports:listAgentRegistry': async (args) => {
      const date =
        typeof args?.[0] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args[0].trim())
          ? args[0].trim()
          : support.formatLocalYYYYMMDD()
      try {
        const { agents } = agentExecRegistry.listAgentsForDate(date, support.claudeMemoryEventsPath())
        return { ok: true, date, agents }
      } catch (e) {
        return { ok: false, date, agents: [], error: e?.message || String(e) }
      }
    },

    'agent-daily-reports:get': async (args) => {
      const payload = args?.[0] || {}
      const date =
        typeof payload.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(payload.date.trim())
          ? payload.date.trim()
          : support.formatLocalYYYYMMDD()
      const stem = typeof payload.stem === 'string' ? payload.stem.trim() : ''
      if (!stem) return { ok: false, error: '缺少 stem' }
      return agentDailyReports.readAgentDailyReport(deps.dailyReportsDir?.() || '', date, stem)
    },

    'agent-daily-reports:save': async (args) => {
      const payload = args?.[0] || {}
      const date = typeof payload.date === 'string' ? payload.date : support.formatLocalYYYYMMDD()
      const stem = typeof payload.stem === 'string' ? payload.stem : ''
      const content = typeof payload.content === 'string' ? payload.content : ''
      if (!stem) return { ok: false, error: '缺少 stem' }
      return agentDailyReports.writeAgentDailyReport(deps.dailyReportsDir?.() || '', date, stem, content)
    },

    'agent-daily-reports:buildFromEvents': async (args) => {
      const payload = args?.[0] || {}
      const date = typeof payload.date === 'string' ? payload.date : support.formatLocalYYYYMMDD()
      const stem = typeof payload.stem === 'string' ? payload.stem.trim() : ''
      if (!stem) return { ok: false, error: '缺少 stem' }
      return agentDailyReports.buildAgentDailyReportFromEvents(
        deps.dailyReportsDir?.() || '',
        date,
        stem,
        support.claudeMemoryEventsPath(),
      )
    },

    'agent-daily-reports:generate': async (args) => {
      const payload = args?.[0] || {}
      const date =
        typeof payload.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(payload.date.trim())
          ? payload.date.trim()
          : support.formatLocalYYYYMMDD()
      const stem = typeof payload.stem === 'string' ? payload.stem.trim() : ''
      if (!stem) return { ok: false, error: '缺少 stem' }
      const settings = loadChatSettings()
      const model = settings.model?.trim()
      if (!model) return { ok: false, error: '未配置 Claude Code 模型' }
      const cur = agentDailyReports.readAgentDailyReport(deps.dailyReportsDir?.() || '', date, stem)
      const draft = cur.content || agentDailyReports.defaultReportMarkdown(stem, date)
      const prompt = [
        '你是项目助理。根据以下 Agent 日报草稿，用简体中文更新整份 Markdown：',
        '1. 填写「执行摘要」3～5 条要点；',
        '2. 保留「今日活动」已有条目；',
        '3. 若有信息则补充「产出与变更」「风险与待办」；',
        '4. 不要删除文首标题行；',
        '5. 只输出完整 Markdown，不要解释。',
        '',
        draft,
      ].join('\n')
      const r = await deps.runClaudeCodePrint({ prompt, model, timeoutMs: 0 })
      if (!r.ok) return { ok: false, error: r.error || 'Claude 生成失败' }
      const content = (r.content || '').trim() || draft
      return agentDailyReports.writeAgentDailyReport(deps.dailyReportsDir?.() || '', date, stem, content)
    },

    'reference-files:readAsImageAttachments': async (args) => {
      const filePaths = args?.[0]
      const items = []
      if (!Array.isArray(filePaths)) return { ok: false, items: [] }
      const byExt = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
      }
      for (const fp of filePaths.slice(0, 8)) {
        if (typeof fp !== 'string' || !fp.trim()) continue
        const abs = path.resolve(fp.trim())
        const ext = path.extname(abs).toLowerCase()
        const mime = byExt[ext]
        if (!mime || !fs.existsSync(abs)) continue
        try {
          const buf = fs.readFileSync(abs)
          if (buf.length > 1_200_000) continue
          items.push({
            kind: 'image',
            name: path.basename(abs),
            mime,
            dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
          })
        } catch {
          /* skip */
        }
      }
      return { ok: items.length > 0, items }
    },

    'agentExecution:readTail': async (args) => {
      const stem = typeof args?.[0] === 'string' ? args[0].trim() : ''
      if (!stem || stem.length > 120) return { ok: false, error: '无效 Agent 标识', content: '' }
      const stemLower = stem.toLowerCase()
      const appPath = deps.appLogFilePath?.()
      const appR = support.readTextFileTail(appPath || '', 6000, 900_000, '')
      const appLines = (appR.content || '').split('\n').filter((l) => l.toLowerCase().includes(stemLower))
      const parts = []
      if (appLines.length) {
        parts.push(`【应用日志 · 匹配 ${stem}】\n${appLines.slice(-220).join('\n')}`)
      }
      const evR = support.readTextFileTail(support.claudeMemoryEventsPath(), 6000, 650_000, '')
      const evMatched = (evR.content || '')
        .split('\n')
        .filter((l) => l.toLowerCase().includes(stemLower))
        .slice(-80)
      if (evMatched.length) {
        parts.push(`【events.jsonl · 匹配 ${stem}】\n${evMatched.join('\n')}`)
      }
      if (!parts.length) {
        return { ok: true, content: `（暂无与「${stem}」相关的执行记录）` }
      }
      return { ok: true, content: parts.join('\n\n---\n\n') }
    },

    'claude-memory:todayEventsSummary': async (args) => {
      const date =
        typeof args?.[0] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args[0].trim())
          ? args[0].trim()
          : support.formatLocalYYYYMMDD()
      return support.summarizeClaudeEventsForDailyReport(date)
    },

    'claude-logs:bundleMarkdown': async (args) => {
      const n =
        typeof args?.[0]?.maxLinesPerSection === 'number' && args[0].maxLinesPerSection > 0
          ? Math.min(300, args[0].maxLinesPerSection)
          : 140
      return support.buildClaudeCodeBundleMarkdown(n)
    },

    'agent-os:metaAnalyze': async () => {
      try {
        const { analyze_system_performance } = require(path.join(CAD, 'meta-agent-runtime.js'))
        return analyze_system_performance(loadWorkspace())
      } catch (e) {
        return { ok: false, error: e?.message || String(e), readOnly: true }
      }
    },

    'agent-os:workflowRun': async (args) => {
      try {
        const wf = require(path.join(CAD, 'workflow-graph-runtime.js'))
        const payload = args?.[0] || {}
        const def =
          payload?.definition && typeof payload.definition === 'object' ? payload.definition : payload
        if (!def || !Array.isArray(def.nodes)) return { ok: false, error: '缺少 definition.nodes' }
        const g = wf.create_workflow_graph(def)
        if (!g.ok) return { ok: false, error: g.error }
        const ws = loadWorkspace()
        const useMcp = Boolean(payload?.useLocalMcpNodes)
        // 禁止 stub 假成功：未启用本地 MCP 节点时硬失败
        if (!useMcp) {
          return {
            ok: false,
            error: '须 useLocalMcpNodes:true 才能真实执行工作流节点（已禁止 stub 占位成功）',
          }
        }
          const { createMcpWorkflowNodeExecutor } = require(path.join(CAD, 'workflow-node-executor.js'))
        const execute_workflow_node = createMcpWorkflowNodeExecutor({
            runLocalMcpOrchestration,
            getWorkspace: loadWorkspace,
            getSettings: loadChatSettings,
            bundledMcpServerJs: support.bundledOllamaMcpServerPath(),
            readAgentMarkdown: support.readClaudeAgentMarkdownContent,
            stemFromBasename: support.stemFromAgentBasenameForOrchestration,
            buildCrossAgent: buildCrossAgentContextMarkdown,
            applyWorkspaceWrites: applyWritesInWorkspace,
            shouldAbort: () => false,
          })
        const out = await wf.execute_workflow_async({
          graph: g,
          execute_workflow_node,
          ctx: typeof payload?.ctx === 'object' ? payload.ctx : {},
        })
        return { ok: out.ok, trace: out.trace, aggregate: out.aggregate, usedLocalMcpNodes: true }
      } catch (e) {
        return { ok: false, error: e?.message || String(e) }
      }
    },

    'agent-os:qualityReport': async () => {
      try {
        const { generate_quality_report } = require(path.join(CAD, 'agent-os-evaluation.js'))
        return { ok: true, report: generate_quality_report(loadWorkspace()) }
      } catch (e) {
        return { ok: false, error: e?.message || String(e) }
      }
    },

    'agent-os:runtimeVersion': async () => {
      try {
        const pkg = JSON.parse(
          fs.readFileSync(path.join(CAD, '../agent-os-runtime/package.json'), 'utf8'),
        )
        return { ok: true, version: String(pkg.version || '0.0.0') }
      } catch (e) {
        return { ok: false, error: e?.message || String(e) }
      }
    },
  }
}

module.exports = {
  init,
  createHandlers,
  runScheduledTaskWithMeta,
  executeScheduledTask,
  listScheduledTasks: loadScheduledTasks,
}
