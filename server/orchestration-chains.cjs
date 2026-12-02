'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

const { projectDataDir: PROJECT_DATA_DIR } = require('./project-data-path.cjs')
const { normalizeChainInputSchema } = require('./chain-inputs.cjs')
const LEGACY_DATA_DIR = path.join(require('node:os').homedir(), '.claude-workbench')

function orchestrationChainPath() {
  return {
    primary: path.join(PROJECT_DATA_DIR, 'orchestration', 'active-chain.json'),
    legacy: path.join(LEGACY_DATA_DIR, 'orchestration', 'active-chain.json'),
  }
}

function orchestrationChainsDir() {
  return path.join(PROJECT_DATA_DIR, 'orchestration', 'chains')
}

function orchestrationChainsIndexPath() {
  return path.join(PROJECT_DATA_DIR, 'orchestration', 'chains-index.json')
}

function ensureProjectDataDir() {
  fs.mkdirSync(PROJECT_DATA_DIR, { recursive: true })
}

function writeJson(file, value) {
  const pending = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(pending, JSON.stringify(value, null, 2), 'utf8')
    fs.renameSync(pending, file)
  } finally {
    if (fs.existsSync(pending)) fs.rmSync(pending, { force: true })
  }
}

/** 运行输入只保留字符串键值，避免把任意对象写进任务链状态 */
function normalizeRunInputs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const values = {}
  for (const [key, value] of Object.entries(raw)) {
    const k = String(key ?? '').trim()
    if (!/^[A-Za-z_][\w-]*$/.test(k)) continue
    if (value == null) continue
    const v = String(value).trim()
    if (v) values[k] = v
  }
  return values
}

function normalizeStepList(raw) {
  const steps = Array.isArray(raw) ? raw : []
  const usedIds = new Set(steps.map((step) => String(step?.taskId ?? '').trim()).filter(Boolean))
  return steps
    .map((s, index) => {
      let taskId = String(s?.taskId ?? '').trim()
      if (!taskId) {
        taskId = `step-${index + 1}`
        while (usedIds.has(taskId)) taskId += '-'
        usedIds.add(taskId)
      }
      const execution = s?.execution
      return {
        agentName: String(s?.agentName ?? '').trim(),
        taskId,
        instruction: String(s?.instruction ?? '').trim(),
        skills: Array.isArray(s?.skills) ? s.skills.map(String).map(s => s.trim()).filter(Boolean) : [],
        mcps: Array.isArray(s?.mcps) ? s.mcps.map(String).map(s => s.trim()).filter(Boolean) : [],
        ...(Array.isArray(s?.depends_on) ? { depends_on: [...new Set(s.depends_on.map(String).map(s => s.trim()).filter(Boolean))] } : {}),
        ...(s?.runRequestId ? { runRequestId: String(s.runRequestId) } : {}),
        ...(s?.acceptanceRequestId ? { acceptanceRequestId: String(s.acceptanceRequestId) } : {}),
        ...(s?.model ? { model: String(s.model).trim() } : {}),
        ...(execution && ['passed', 'failed'].includes(execution.status)
          ? { execution: {
              status: execution.status,
              evidence: String(execution.evidence || ''),
              artifacts: Array.isArray(execution.artifacts) ? execution.artifacts.map(String) : [],
              ...(execution.phase === 'acceptance' ? { phase: 'acceptance' } : {}),
              ...(execution.stopReason ? { stopReason: execution.stopReason } : {}),
              ...(Number.isFinite(Number(execution.durationMs))
                ? { durationMs: Math.max(0, Math.floor(Number(execution.durationMs))) }
                : {}),
            } }
          : {}),
      }
    })
    .filter((s) => s.agentName && s.instruction)
}

/**
 * 自动分发配置只认 auto；fixed / 缺省都归一为 null（定义里不写死模式字段）。
 * 候选 Agent 与步数上限完全由链自己声明，代码不预设任何 Agent。
 */
function normalizeDispatch(raw) {
  const dispatch = raw && typeof raw === 'object' ? raw : {}
  if (String(dispatch.mode ?? '').trim() !== 'auto') return null
  const seen = new Set()
  const candidateAgents = []
  for (const item of Array.isArray(dispatch.candidateAgents) ? dispatch.candidateAgents : []) {
    const stem = String(item ?? '').trim().replace(/\.md$/i, '')
    if (!stem || seen.has(stem)) continue
    seen.add(stem)
    candidateAgents.push(stem)
  }
  const rawMax = Number(dispatch.maxSteps)
  const maxSteps = Number.isFinite(rawMax) ? Math.min(20, Math.max(1, Math.floor(rawMax))) : 8
  return { mode: 'auto', candidateAgents, maxSteps }
}

function normalizeState(raw) {
  const state = raw && typeof raw === 'object' ? raw : {}
  const inputSchema = normalizeChainInputSchema(state.inputSchema)
  const runInputs = normalizeRunInputs(state.runInputs)
  const dispatch = normalizeDispatch(state.dispatch)
  const normalizedSteps = normalizeStepList(state.steps)
  // plan 只属于本次运行：固定链和自动分发链都可携带本次确认过的执行计划；
  // start/plan RPC 写入活跃链状态，保存链定义时被 chainDefinition 丢弃。
  const plan = normalizeStepList(state.plan)
  return {
    status: typeof state.status === 'string' ? state.status : 'idle',
    currentIndex: Number.isFinite(state.currentIndex) ? state.currentIndex : 0,
    ...(state.runSessionId ? { runSessionId: String(state.runSessionId) } : {}),
    ...(state.runWorkspace ? { runWorkspace: String(state.runWorkspace) } : {}),
    ...(inputSchema.length ? { inputSchema } : {}),
    ...(Object.keys(runInputs).length ? { runInputs } : {}),
    ...(dispatch ? { dispatch } : {}),
    ...(plan.length ? { plan } : {}),
    steps: normalizedSteps,
  }
}

function normalizeChainCategory(value) {
  if (value === 'single' || value === 'pipeline') return value
  return 'custom'
}

function chainDefinition(state) {
  const definition = normalizeState({
    steps: state?.steps,
    inputSchema: state?.inputSchema,
    dispatch: state?.dispatch,
  })
  // plan 是运行产物，绝不写回链定义；步骤执行痕迹同理。
  delete definition.plan
  for (const step of definition.steps) {
    delete step.execution
    delete step.runRequestId
    delete step.acceptanceRequestId
    delete step.model
  }
  return definition
}

function summarizeChain(record) {
  const state = normalizeState(record?.state)
  const id = String(record.id)
  const dispatch = state.dispatch ?? null
  const plan = Array.isArray(state.plan) ? state.plan : []
  // 自动分发链可以把固定步骤当作流程模板：未生成计划时按模板展示流程规模
  const templateAgents = [...new Set(state.steps.map((s) => s.agentName).filter(Boolean))]
  return {
    id,
    name: String(record.name || '未命名任务链'),
    description: String(record.description || ''),
    category: normalizeChainCategory(record?.category),
    enabled: record.enabled !== false,
    templateId: record.templateId ? String(record.templateId) : null,
    official: id.startsWith('official-'),
    userModified: Boolean(record.userModified),
    /** 自动分发链用候选 Agent 供聊天目录匹配；空候选池表示所有 Agent 可见 */
    agentStems: dispatch ? [...dispatch.candidateAgents] : templateAgents,
    // 两种模式都以本次确认的计划为准；未生成计划时退回流程模板步数
    stepCount: plan.length || state.steps.length,
    dispatchMode: dispatch ? 'auto' : 'fixed',
    ...(dispatch ? { maxSteps: dispatch.maxSteps } : {}),
    status: state.status,
    currentIndex: state.currentIndex,
    createdAt: record.createdAt || null,
    updatedAt: record.updatedAt || null,
  }
}

function loadIndexRaw() {
  ensureProjectDataDir()
  const p = orchestrationChainsIndexPath()
  if (!fs.existsSync(p)) {
    return { version: 1, activeChainId: null, chains: [] }
  }
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'))
    return {
      version: 1,
      activeChainId: data?.activeChainId ? String(data.activeChainId) : null,
      chains: Array.isArray(data?.chains) ? data.chains : [],
    }
  } catch {
    return { version: 1, activeChainId: null, chains: [] }
  }
}

function saveIndexRaw(index) {
  ensureProjectDataDir()
  const p = orchestrationChainsIndexPath()
  fs.mkdirSync(path.dirname(p), { recursive: true })
  writeJson(p, index)
}

function chainFilePath(id) {
  return path.join(orchestrationChainsDir(), `${id}.json`)
}

function loadChainRecord(id) {
  const p = chainFilePath(id)
  if (!fs.existsSync(p)) return null
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

function saveChainRecord(record) {
  ensureProjectDataDir()
  fs.mkdirSync(orchestrationChainsDir(), { recursive: true })
  writeJson(chainFilePath(record.id), record)
}

function writeActiveChainFile(state) {
  const { primary } = orchestrationChainPath()
  fs.mkdirSync(path.dirname(primary), { recursive: true })
  writeJson(primary, normalizeState(state))
}

function newChainId() {
  return `chain-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

function listOrchestrationChains() {
  reconcileChainsIndex()
  const index = loadIndexRaw()
  const items = []
  for (const row of index.chains) {
    const id = String(row?.id || '')
    if (!id) continue
    const record = loadChainRecord(id)
    if (!record) continue
    items.push(summarizeChain(record))
  }
  return { ok: true, items, activeChainId: index.activeChainId, error: null }
}

/** 补齐 chains/*.json 未入索引的条目，并移除索引中已丢失的文件 */
function reconcileChainsIndex() {
  const index = loadIndexRaw()
  const dir = orchestrationChainsDir()
  let changed = false
  const nextChains = []

  for (const row of index.chains) {
    const id = String(row?.id || '')
    if (!id || !loadChainRecord(id)) {
      changed = true
      continue
    }
    nextChains.push(summarizeChain(loadChainRecord(id)))
  }

  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue
      const id = f.slice(0, -5)
      if (!id || nextChains.some((c) => c.id === id)) continue
      const record = loadChainRecord(id)
      if (!record) continue
      nextChains.push(summarizeChain(record))
      changed = true
    }
  }

  if (changed) {
    index.chains = nextChains
    saveIndexRaw(index)
  }
}

function getOrchestrationChain(id) {
  const record = loadChainRecord(id)
  if (!record) return { ok: false, error: '任务链不存在', chain: null }
  return {
    ok: true,
    chain: {
      ...summarizeChain(record),
      state: normalizeState(record.state),
    },
    error: null,
  }
}

function createOrchestrationChain(payload) {
  const name = String(payload?.name ?? '').trim()
  if (!name) return { ok: false, error: '请填写任务链名称', chain: null }

  const state = chainDefinition(payload?.state)
  if (!state.steps.length && !state.dispatch) {
    return { ok: false, error: '至少需要一个有效步骤', chain: null }
  }
  const id = newChainId()
  const now = new Date().toISOString()
  const record = {
    id,
    name,
    description: String(payload?.description ?? '').trim(),
    category: normalizeChainCategory(payload?.category),
    enabled: payload?.enabled !== false,
    templateId: payload?.templateId ? String(payload.templateId) : null,
    createdAt: now,
    updatedAt: now,
    state,
  }

  saveChainRecord(record)
  const index = loadIndexRaw()
  index.chains.push(summarizeChain(record))
  saveIndexRaw(index)

  return { ok: true, chain: { ...summarizeChain(record), state: record.state }, error: null }
}

function updateOrchestrationChain(id, payload) {
  const record = loadChainRecord(id)
  if (!record) return { ok: false, error: '任务链不存在', chain: null }

  if (payload?.name != null) record.name = String(payload.name).trim() || record.name
  if (payload?.description != null) record.description = String(payload.description).trim()
  if (payload?.enabled != null) record.enabled = Boolean(payload.enabled)
  if (payload?.state != null) {
    const definition = chainDefinition(payload.state)
    // 未显式提交 inputSchema / dispatch 时保留原定义（重置进度等旧调用不会清空配置）
    if (payload.state.inputSchema === undefined) {
      const prevSchema = normalizeChainInputSchema(record.state?.inputSchema)
      if (prevSchema.length) definition.inputSchema = prevSchema
    }
    if (payload.state.dispatch === undefined) {
      const prevDispatch = normalizeDispatch(record.state?.dispatch)
      if (prevDispatch) definition.dispatch = prevDispatch
    }
    if (!definition.steps.length && !definition.dispatch) {
      return { ok: false, error: '至少需要一个有效步骤', chain: null }
    }
    record.state = definition
    if (!payload?.preserveOfficialSync) record.userModified = true
  }
  record.updatedAt = new Date().toISOString()

  saveChainRecord(record)

  const index = loadIndexRaw()
  const i = index.chains.findIndex((c) => c.id === id)
  const summary = summarizeChain(record)
  if (i >= 0) index.chains[i] = summary
  else index.chains.push(summary)
  saveIndexRaw(index)

  if (index.activeChainId === id) {
    writeActiveChainFile(record.state)
  }

  return { ok: true, chain: { ...summary, state: record.state }, error: null }
}

function deleteOrchestrationChain(id) {
  const index = loadIndexRaw()
  const next = index.chains.filter((c) => c.id !== id)
  if (next.length === index.chains.length) {
    return { ok: false, error: '任务链不存在' }
  }
  index.chains = next
  if (index.activeChainId === id) {
    index.activeChainId = null
    const { primary } = orchestrationChainPath()
    if (primary && fs.existsSync(primary)) fs.unlinkSync(primary)
  }
  saveIndexRaw(index)
  const p = chainFilePath(id)
  if (fs.existsSync(p)) fs.unlinkSync(p)
  return { ok: true, error: null }
}

function activateOrchestrationChain(id) {
  const record = loadChainRecord(id)
  if (!record) return { ok: false, error: '任务链不存在', state: null }
  if (record.enabled === false) return { ok: false, error: '该任务链已停用', state: null }

  writeActiveChainFile(record.state)
  const index = loadIndexRaw()
  index.activeChainId = id
  saveIndexRaw(index)
  return { ok: true, state: normalizeState(record.state), error: null }
}

function getActiveOrchestrationChainId() {
  return loadIndexRaw().activeChainId
}

function syncOrchestrationChainState(state) {
  const normalized = normalizeState(state)
  const index = loadIndexRaw()
  const record = index.activeChainId && loadChainRecord(index.activeChainId)
  if (record) {
    record.state = normalized
    record.updatedAt = new Date().toISOString()
    saveChainRecord(record)
    const i = index.chains.findIndex((c) => c.id === index.activeChainId)
    if (i >= 0) index.chains[i] = summarizeChain(record)
    saveIndexRaw(index)
  }
  writeActiveChainFile(normalized)
}

function toggleOrchestrationChainEnabled(id, enabled) {
  return updateOrchestrationChain(id, { enabled: Boolean(enabled) })
}

/** 将内置通用官方模板 upsert 到 chains 注册表（id = official-{templateId}） */
function ensureOfficialGenericChains(items) {
  if (!Array.isArray(items)) return { ok: false, error: '无效 payload', synced: 0 }
  const index = loadIndexRaw()
  let synced = 0
  const now = new Date().toISOString()

  for (const item of items) {
    const templateId = String(item?.templateId ?? '').trim()
    if (!templateId) continue
    const id = `official-${templateId}`
    const state = chainDefinition(item)
    if (!state.steps.length && !state.dispatch) continue

    let record = loadChainRecord(id)
    if (record?.userModified) {
      if (item?.name) record.name = String(item.name)
      if (item?.description != null) record.description = String(item.description)
      record.updatedAt = now
      saveChainRecord(record)
      const summary = summarizeChain(record)
      const i = index.chains.findIndex((c) => c.id === id)
      if (i >= 0) index.chains[i] = summary
      else index.chains.push(summary)
      continue
    }

    if (!record) {
      record = {
        id,
        name: String(item?.name || templateId),
        description: String(item?.description || ''),
        category: normalizeChainCategory(item?.category),
        enabled: true,
        templateId,
        userModified: false,
        createdAt: now,
        updatedAt: now,
        state,
      }
    } else {
      record.name = String(item?.name || record.name)
      record.description = String(item?.description ?? record.description)
      record.category = normalizeChainCategory(item?.category ?? record.category)
      record.templateId = templateId
      record.enabled = record.enabled !== false
      if (record.state?.status === 'idle' && JSON.stringify(chainDefinition(record.state)) !== JSON.stringify(state)) {
        record.state = state
        if (index.activeChainId === id) writeActiveChainFile(state)
      }
      record.updatedAt = now
    }

    saveChainRecord(record)
    const summary = summarizeChain(record)
    const i = index.chains.findIndex((c) => c.id === id)
    if (i >= 0) index.chains[i] = summary
    else index.chains.push(summary)
    synced += 1
  }

  saveIndexRaw(index)
  return { ok: true, synced, error: null }
}

function listOrchestrationChainsForAgent(agentStem) {
  const stem = String(agentStem ?? '').trim()
  if (!stem) return { ok: false, error: '缺少 agentStem', items: [] }
  const all = listOrchestrationChains()
  const items = (all.items || []).filter((row) => {
    const rec = loadChainRecord(row.id)
    if (!rec) return false
    const state = normalizeState(rec.state)
    if (state.dispatch) {
      return !state.dispatch.candidateAgents.length || state.dispatch.candidateAgents.includes(stem)
    }
    return state.steps.some((s) => s.agentName === stem)
  })
  return { ok: true, items, error: null }
}

const CHAIN_RUN_ARCHIVE_LIMIT = 20

function orchestrationChainRunsRoot() {
  return path.join(PROJECT_DATA_DIR, 'orchestration', 'chain-runs')
}

function safeChainRunSegment(value) {
  const raw = String(value ?? '').trim() || '_unknown'
  return raw.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120)
}

function chainRunsDirFor(chainId) {
  return path.join(orchestrationChainRunsRoot(), safeChainRunSegment(chainId))
}

function normalizeChainRunManifestStep(step) {
  const execution = step?.execution && typeof step.execution === 'object' ? step.execution : null
  const status = execution?.status || (step?.status ? String(step.status) : 'pending')
  const evidence = String(execution?.evidence || step?.evidence || '')
  const artifacts = Array.isArray(execution?.artifacts)
    ? execution.artifacts.map(String)
    : Array.isArray(step?.artifacts)
      ? step.artifacts.map(String)
      : []
  const durationRaw = execution?.durationMs ?? step?.durationMs
  const durationMs = Number.isFinite(Number(durationRaw))
    ? Math.max(0, Math.floor(Number(durationRaw)))
    : null
  const error = status === 'failed'
    ? String(step?.error || evidence || '').trim()
    : String(step?.error || '').trim()
  return {
    taskId: String(step?.taskId || ''),
    agentName: String(step?.agentName || ''),
    instruction: String(step?.instruction || ''),
    skills: Array.isArray(step?.skills) ? step.skills.map(String) : [],
    mcps: Array.isArray(step?.mcps) ? step.mcps.map(String) : [],
    ...(step?.model ? { model: String(step.model) } : {}),
    status,
    evidence,
    artifacts,
    ...(execution?.phase === 'acceptance' || step?.phase === 'acceptance' ? { phase: 'acceptance' } : {}),
    ...(durationMs != null ? { durationMs } : {}),
    ...(error ? { error } : {}),
  }
}

function pruneChainRuns(chainId, limit = CHAIN_RUN_ARCHIVE_LIMIT) {
  const dir = chainRunsDirFor(chainId)
  if (!fs.existsSync(dir)) return
  const ranked = fs.readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const file = path.join(dir, name)
      let endedAt = 0
      try {
        endedAt = fs.statSync(file).mtimeMs
        const data = JSON.parse(fs.readFileSync(file, 'utf8'))
        const parsed = Date.parse(String(data?.endedAt || ''))
        if (Number.isFinite(parsed)) endedAt = parsed
      } catch {
        /* keep mtime */
      }
      return { file, endedAt }
    })
    .sort((a, b) => b.endedAt - a.endedAt)
  for (const stale of ranked.slice(Math.max(1, limit))) {
    try {
      fs.unlinkSync(stale.file)
    } catch {
      /* ignore */
    }
  }
}

/** 将一次链运行清单写入项目数据目录（.claudecode/orchestration/chain-runs/） */
function archiveChainRun(payload) {
  const chainId = String(payload?.chainId || '').trim()
  if (!chainId) return { ok: false, error: '缺少 chainId', run: null }
  const endedAt = payload?.endedAt ? String(payload.endedAt) : new Date().toISOString()
  const startedAt = payload?.startedAt ? String(payload.startedAt) : endedAt
  const runId = String(payload?.runId || '').trim()
    || `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  const steps = (Array.isArray(payload?.steps) ? payload.steps : []).map(normalizeChainRunManifestStep)
  const manifest = {
    version: 1,
    runId,
    chainId,
    chainName: String(payload?.chainName || ''),
    startedAt,
    endedAt,
    status: String(payload?.status || 'unknown'),
    inputs: normalizeRunInputs(payload?.inputs),
    steps,
    ...(payload?.source ? { source: String(payload.source) } : {}),
    ...(payload?.lastError ? { lastError: String(payload.lastError) } : {}),
    ...(payload?.runSessionId ? { runSessionId: String(payload.runSessionId) } : {}),
    ...(payload?.runWorkspace ? { runWorkspace: String(payload.runWorkspace) } : {}),
  }
  const dir = chainRunsDirFor(chainId)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${safeChainRunSegment(runId)}.json`)
  writeJson(file, manifest)
  pruneChainRuns(chainId, CHAIN_RUN_ARCHIVE_LIMIT)
  return { ok: true, run: manifest, path: file, error: null }
}

function listChainRuns(chainId, opts = {}) {
  const id = String(chainId || '').trim()
  if (!id) return { ok: false, error: '缺少 chainId', items: [] }
  const limitRaw = Number(opts?.limit)
  const limit = Number.isFinite(limitRaw) ? Math.min(50, Math.max(1, Math.floor(limitRaw))) : 20
  const dir = chainRunsDirFor(id)
  if (!fs.existsSync(dir)) return { ok: true, items: [], error: null }
  const items = fs.readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
        const steps = Array.isArray(data?.steps) ? data.steps : []
        return {
          runId: String(data?.runId || name.slice(0, -5)),
          chainId: String(data?.chainId || id),
          chainName: String(data?.chainName || ''),
          startedAt: data?.startedAt || null,
          endedAt: data?.endedAt || null,
          status: String(data?.status || 'unknown'),
          stepCount: steps.length,
          passedCount: steps.filter((step) => step?.status === 'passed').length,
          failedCount: steps.filter((step) => step?.status === 'failed').length,
        }
      } catch {
        return null
      }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.endedAt || '').localeCompare(String(a.endedAt || '')))
    .slice(0, limit)
  return { ok: true, items, error: null }
}

function getChainRun(chainId, runId) {
  const id = String(chainId || '').trim()
  const rid = String(runId || '').trim()
  if (!id || !rid) return { ok: false, error: '缺少 chainId 或 runId', run: null }
  const file = path.join(chainRunsDirFor(id), `${safeChainRunSegment(rid)}.json`)
  if (!fs.existsSync(file)) return { ok: false, error: '运行记录不存在', run: null }
  try {
    return { ok: true, run: JSON.parse(fs.readFileSync(file, 'utf8')), error: null }
  } catch (e) {
    return { ok: false, error: e?.message || String(e), run: null }
  }
}

/** 聊天区完成摘要：逐步状态 / 失败原因 / 关键产物 */
function buildChainRunChatSummary(steps, opts = {}) {
  const list = Array.isArray(steps) ? steps : []
  const status = String(opts?.status || '')
  const lastError = String(opts?.lastError || '').trim()
  const statusLabel =
    status === 'completed' ? '全部完成'
      : status === 'partial_success' ? '部分完成'
        : status === 'paused' ? '已暂停'
          : status === 'failed' ? '失败'
            : (status || '结束')
  const lines = [`【任务链执行完毕】共 ${list.length} 步（${statusLabel}）。`, '']
  for (let i = 0; i < list.length; i += 1) {
    const step = list[i]
    const st = step?.execution?.status || step?.status || 'pending'
    const label = st === 'passed' ? '通过' : st === 'failed' ? '失败' : st === 'pending' ? '未执行' : String(st)
    const agentName = String(step?.agentName || '?')
    const taskId = String(step?.taskId || '').trim()
    lines.push(`${i + 1}. [${label}] ${agentName}${taskId ? ` · ${taskId}` : ''}`)
    if (st === 'failed') {
      const err = String(step?.execution?.evidence || step?.error || lastError || '').trim()
      if (err) lines.push(`   失败：${err.slice(0, 240)}`)
    }
    const artifacts = step?.execution?.artifacts || step?.artifacts || []
    if (Array.isArray(artifacts) && artifacts.length) {
      const shown = artifacts.slice(0, 5).map(String)
      const more = artifacts.length > 5 ? ` 等 ${artifacts.length} 个` : ''
      lines.push(`   产物：${shown.join('、')}${more}`)
    }
  }
  if (lastError && status !== 'completed') {
    lines.push('', `说明：${lastError}`)
  }
  return lines.join('\n')
}

/** 从 docs/chains 导入任务链（保留 id；本地 userModified 时仅更新元数据） */
function importOrchestrationChainRecords(records, opts = {}) {
  if (!Array.isArray(records)) return { ok: false, error: '无效 payload', imported: 0, skipped: 0, results: [] }
  const overwrite = opts.overwrite !== false
  const index = loadIndexRaw()
  const now = new Date().toISOString()
  let imported = 0
  let skipped = 0
  const results = []

  for (const raw of records) {
    const id = String(raw?.id || '').trim()
    if (!id) continue
    const state = normalizeState(raw?.state)
    if (!state.steps.length && !state.dispatch) {
      skipped += 1
      results.push({ id, action: 'skipped', reason: 'no-steps' })
      continue
    }

    const existing = loadChainRecord(id)
    if (existing?.userModified && !overwrite) {
      skipped += 1
      results.push({ id, action: 'skipped', reason: 'userModified' })
      continue
    }

    if (existing?.userModified) {
      existing.name = String(raw?.name || existing.name)
      existing.description = String(raw?.description ?? existing.description)
      existing.enabled = raw?.enabled !== false
      existing.updatedAt = now
      saveChainRecord(existing)
      const summary = summarizeChain(existing)
      const i = index.chains.findIndex((c) => c.id === id)
      if (i >= 0) index.chains[i] = summary
      else index.chains.push(summary)
      skipped += 1
      results.push({ id, action: 'metadata-only', reason: 'userModified' })
      continue
    }

    const record = {
      id,
      name: String(raw?.name || existing?.name || '未命名任务链'),
      description: String(raw?.description ?? existing?.description ?? ''),
      category: normalizeChainCategory(raw?.category ?? existing?.category),
      enabled: raw?.enabled !== false,
      templateId: raw?.templateId ? String(raw.templateId) : existing?.templateId || null,
      official: id.startsWith('official-') || Boolean(raw?.official),
      userModified: Boolean(raw?.userModified),
      createdAt: existing?.createdAt || raw?.createdAt || now,
      updatedAt: now,
      state,
    }
    saveChainRecord(record)
    const summary = summarizeChain(record)
    const i = index.chains.findIndex((c) => c.id === id)
    if (i >= 0) index.chains[i] = summary
    else index.chains.push(summary)
    imported += 1
    results.push({ id, action: existing ? 'updated' : 'created' })
  }

  saveIndexRaw(index)
  return { ok: true, imported, skipped, results, error: null }
}

module.exports = {
  normalizeState,
  normalizeDispatch,
  listOrchestrationChains,
  getOrchestrationChain,
  createOrchestrationChain,
  updateOrchestrationChain,
  deleteOrchestrationChain,
  activateOrchestrationChain,
  getActiveOrchestrationChainId,
  syncOrchestrationChainState,
  toggleOrchestrationChainEnabled,
  ensureOfficialGenericChains,
  listOrchestrationChainsForAgent,
  importOrchestrationChainRecords,
  archiveChainRun,
  listChainRuns,
  getChainRun,
  buildChainRunChatSummary,
  CHAIN_RUN_ARCHIVE_LIMIT,
}
