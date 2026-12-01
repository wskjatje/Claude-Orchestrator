import { runHostAgentLoop, abortHostAgent } from './host-agent-loop.mjs'
import path from 'node:path'
import { loadWorkspace } from './store.mjs'
import { PROJECT_DATA_DIR } from './paths.mjs'
import {
  HOST_RUN_TERMINAL_STATES,
  isProcessAlive,
  listHostAgentRuns,
  readHostAgentRun,
  recoverableHostAgentRuns,
  writeHostAgentRun,
} from './host-agent-run-store.mjs'
import { classifyFailure, failureSummary } from './failure-taxonomy.mjs'

const running = new Map()

function nowIso() {
  return new Date().toISOString()
}

function publicStatus(record) {
  if (!record) return { exists: false, state: 'missing' }
  return {
    exists: true,
    requestId: record.requestId,
    state: record.state,
    attempts: Number(record.attempts) || 0,
    recovered: Boolean(record.recovered),
    interactionMode: record.payload?.interactionMode || record.result?.mode,
    startedAt: record.startedAt || null,
    updatedAt: record.updatedAt || null,
    completedAt: record.completedAt || null,
    progress: record.progress || null,
    result: HOST_RUN_TERMINAL_STATES.has(record.state) ? record.result || null : null,
  }
}

function emitState(callbacks, record) {
  try {
    callbacks?.onState?.(publicStatus(record))
  } catch {
    // 状态广播不能改变任务执行。
  }
}

async function executeRecord(record, callbacks, { dataDir, runner }) {
  const requestId = record.requestId
  const active = running.get(requestId)
  if (active) return active

  const promise = (async () => {
    let started = {
      ...record,
      state: 'running',
      ownerPid: process.pid,
      attempts: (Number(record.attempts) || 0) + 1,
      startedAt: record.startedAt || nowIso(),
      updatedAt: nowIso(),
    }
    writeHostAgentRun(dataDir, started)
    emitState(callbacks, started)

    try {
      const workspace = started.payload.workspaceRoot
      if (workspace && path.resolve(loadWorkspace() || '.') !== path.resolve(workspace)) {
        throw new Error('请切回任务原工作区后继续')
      }
      const result = await runner({
        ...started.payload,
        requestId,
        checkpointDataDir: dataDir,
        ...(started.recovered ? {
          recoverProgress: true,
          resumeState: started.progress || started.payload.resumeState,
        } : {}),
        onProgress: (progress) => {
          started = { ...started, progress: { ...started.progress, ...progress }, updatedAt: nowIso() }
          writeHostAgentRun(dataDir, started)
        },
        onDelta: (chunk) => callbacks?.onDelta?.(requestId, chunk),
        onToolEvent: (event) => callbacks?.onToolEvent?.(requestId, event),
      })
      const state = result?.aborted ? 'cancelled' : result?.ok ? 'succeeded' : 'failed'
      const progress = {
        ...started.progress,
        requestId,
        originalIntent: started.payload.turnIntent,
        interactionMode: started.payload.interactionMode,
        requiresWrite: started.payload.requireAppliedWrite,
        taskPrompt: started.payload.taskPrompt,
        readOnly: started.payload.readOnlyTurn,
        phase: state === 'succeeded' && !result?.truncated ? 'completed' : 'paused',
        ...(result?.ok && !result?.truncated ? { stopReason: null } : {
          stopReason: {
            code: result?.errorType || state,
            layer: result?.failure?.layer || '',
            label: result?.failure?.label || '',
            message: result?.error || '',
            nextAction: result?.failure?.nextAction || '',
          },
        }),
        // 以本轮最终账本覆盖增量快照，确保暂停后前端与续跑入口看到相同的待办/证据。
        ...(result?.taskProgress ? { taskProgress: result.taskProgress } : {}),
        ...(result?.failure ? { failure: result.failure } : {}),
      }
      const persistedResult = result && {
        writtenPaths: progress.writtenPaths,
        todos: progress.todos,
        checkpointId: progress.checkpointId,
        toolTrace: progress.toolTrace,
        ...result,
        execution: progress,
      }
      const completed = {
        ...started,
        state,
        ownerPid: null,
        updatedAt: nowIso(),
        completedAt: nowIso(),
        progress,
        result: persistedResult,
      }
      writeHostAgentRun(dataDir, completed)
      emitState(callbacks, completed)
      return persistedResult
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const failure = classifyFailure({ message })
      const progress = {
        ...started.progress,
        phase: 'paused',
        stopReason: {
          code: 'execution-error',
          layer: failure.layer,
          label: failure.label,
          message,
          nextAction: failure.nextAction,
        },
        failure: failureSummary(failure),
      }
      const result = {
        ok: false, content: '', error: message, execution: progress,
        writtenPaths: progress.writtenPaths, todos: progress.todos,
        checkpointId: progress.checkpointId, toolTrace: progress.toolTrace,
        taskProgress: progress.taskProgress,
        failure: failureSummary(failure),
        errorLayer: failure.layer,
      }
      const failed = {
        ...started,
        state: 'failed',
        ownerPid: null,
        updatedAt: nowIso(),
        completedAt: nowIso(),
        progress,
        result,
      }
      writeHostAgentRun(dataDir, failed)
      emitState(callbacks, failed)
      return result
    } finally {
      running.delete(requestId)
    }
  })()

  running.set(requestId, promise)
  return promise
}

export async function startDurableHostAgentRun(
  payload,
  callbacks = {},
  { dataDir = PROJECT_DATA_DIR, runner = runHostAgentLoop, recovered = false } = {},
) {
  const requestId = String(payload?.requestId || '').trim()
  if (!requestId) {
    return { ok: false, content: '', error: 'Host Agent 持久化执行缺少 requestId' }
  }

  const current = readHostAgentRun(dataDir, requestId)
  if (!current && payload?.resumeExistingOnly) {
    return { ok: false, content: '', error: '原任务运行记录不存在，恢复已停止。' }
  }
  if (current?.payload?.sessionId && current.payload.sessionId !== payload?.sessionId) {
    return { ok: false, content: '', error: '任务属于其他会话，无法继续。' }
  }
  if (current?.payload?.workspaceRoot && payload?.workspaceRoot &&
      path.resolve(current.payload.workspaceRoot) !== path.resolve(payload.workspaceRoot)) {
    return { ok: false, content: '', error: '请切回任务原工作区后继续' }
  }
  const planId = current?.payload?.planId || payload?.planId
  let boundPlan = current?.payload?.boundPlan
  if (current && payload?.planId && current.payload?.planId !== payload.planId) {
    return { ok: false, content: '', error: '运行已绑定原方案，请使用原方案继续。' }
  }
  if (planId) {
    if (payload?.readOnlyTurn || payload?.allowWrites !== true || payload?.autoApplyWrites !== true) {
      return { ok: false, content: '', error: '已保存的实施方案只能在 Agent 模式执行。' }
    }
    if (!current) {
      const source = readHostAgentRun(dataDir, planId)
      if (source?.state !== 'succeeded' || source.result?.truncated ||
          source.result?.proposal?.id !== planId ||
          !payload.sessionId || source.payload.sessionId !== payload.sessionId ||
          !payload.workspaceRoot || source.payload.workspaceRoot !== payload.workspaceRoot) {
        return { ok: false, content: '', error: '当前会话和工作区没有可执行的所选方案。' }
      }
      const existing = listHostAgentRuns(dataDir).find((record) =>
        record.payload?.planId === planId && record.payload.sessionId === payload.sessionId &&
        record.payload.workspaceRoot === payload.workspaceRoot)
      if (existing) {
        return { ok: false, content: '', error: '此方案已有运行，请在原会话记录中查看或继续。' }
      }
      boundPlan = source.result.proposal
    }
  }
  if (current && HOST_RUN_TERMINAL_STATES.has(current.state)) {
    const canResume = payload?.resumePendingAgentWork === true &&
      (current.state !== 'succeeded' || current.result?.truncated === true)
    const canResumeTimeout = payload?.resumeTransientFailure === true &&
      current.state === 'failed' && current.result?.retryable === true &&
      (current.result?.errorType === 'model-timeout' ||
        current.result?.errorType === 'no-progress' ||
        current.result?.errorType === 'verification-unavailable' ||
        current.result?.errorType === 'verification-failed' || current.result?.errorType === 'tool-turn-limit')
    if (!canResume && !canResumeTimeout) {
      return current.result || { ok: false, content: '', error: 'Host Agent 终态结果缺失' }
    }
    if ((typeof current.payload?.allowWrites === 'boolean' && current.payload.allowWrites !== payload.allowWrites) ||
        (typeof current.payload?.autoApplyWrites === 'boolean' && current.payload.autoApplyWrites !== payload.autoApplyWrites)) {
      return { ok: false, content: '', error: '请切回原任务的执行模式后继续。' }
    }
    const resumed = {
      ...current,
      state: 'queued',
      ownerPid: null,
      cancelRequested: false,
      cancelSource: '',
      recovered: false,
      resumed: true,
      updatedAt: nowIso(),
      completedAt: null,
      payload: {
        ...payload,
        requestId,
        workspaceRoot: current.payload?.workspaceRoot || payload.workspaceRoot,
        taskPrompt: current.payload?.taskPrompt || payload.taskPrompt,
        turnIntent: current.payload?.turnIntent || payload.turnIntent,
        allowedMcpServers: current.payload?.allowedMcpServers,
        mcpIntentText: current.payload?.mcpIntentText ?? current.payload?.userLine,
        planId,
        boundPlan,
        resumePendingAgentWork: true,
        resumeState: {
          ...payload.resumeState,
          ...current.progress,
          ...(current.result?.todos?.length ? { todos: current.result.todos } : {}),
        },
      },
      result: null,
    }
    writeHostAgentRun(dataDir, resumed)
    emitState(callbacks, resumed)
    return executeRecord(resumed, callbacks, { dataDir, runner })
  }
  if (current?.cancelRequested === true) {
    return current.result || { ok: false, content: '', error: '请求已取消', aborted: true }
  }
  if (running.has(requestId)) return running.get(requestId)

  const record = current || {
    version: 1,
    requestId,
    state: 'queued',
    ownerPid: null,
    attempts: 0,
    recovered: false,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    payload: { ...payload, requestId, planId, boundPlan },
    result: null,
  }
  const next = {
    ...record,
    recovered: Boolean(recovered || (record.state === 'running' && !isProcessAlive(record.ownerPid))),
    payload: record.payload || { ...payload, requestId },
    updatedAt: nowIso(),
  }
  writeHostAgentRun(dataDir, next)
  return executeRecord(next, callbacks, { dataDir, runner })
}

export function getDurableHostAgentRunStatus(
  requestId,
  { dataDir = PROJECT_DATA_DIR } = {},
) {
  return publicStatus(readHostAgentRun(dataDir, String(requestId || '').trim()))
}

export function resolveDurableHostContinuation(sessionId, workspaceRoot, { dataDir = PROJECT_DATA_DIR } = {}) {
  if (!sessionId || !workspaceRoot) return { state: 'missing' }
  const root = path.resolve(workspaceRoot)
  const records = listHostAgentRuns(dataDir).filter(({ payload, progress, result }) =>
    payload?.sessionId && payload.workspaceRoot && payload.turnIntent !== 'chat' &&
    (payload.turnIntent === 'write' || payload.requireAppliedWrite ||
      (result?.todos || progress?.todos || []).some(({ status }) => status !== 'completed')),
  ).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  const current = records.find(({ payload }) =>
    payload.sessionId === sessionId && path.resolve(payload.workspaceRoot) === root)
  if (current) {
    if (current.state === 'succeeded' && !current.result?.truncated) return { state: 'completed' }
    if (current.state === 'running' || current.state === 'queued') return { state: 'active' }
    if (current.progress?.pendingMcpInvocation) return { state: 'mcp-outcome-unknown' }
    const { payload, progress, result, requestId } = current
    const ledger = progress?.taskProgress || result?.taskProgress
    return { state: 'resumable', run: {
      requestId, taskPrompt: payload.taskPrompt || payload.userLine, originalIntent: payload.turnIntent,
      requiresWrite: payload.requireAppliedWrite, planId: payload.planId, verified: result?.verified,
      retryable: result?.retryable, errorType: result?.errorType,
      todos: result?.todos || progress?.todos, writtenPaths: result?.writtenPaths || progress?.writtenPaths,
      checkpointId: result?.checkpointId || progress?.checkpointId,
      taskProgress: ledger ? {
        idle: ledger.idle,
        idleLimit: ledger.idleLimit,
        completed: ledger.completed || {},
        evidenceCounts: Object.fromEntries(Object.entries(ledger.evidence || {})
          .map(([id, keys]) => [id, Array.isArray(keys) ? keys.length : 0])),
      } : undefined,
      failure: result?.failure || progress?.failure || null,
      execution: {
        interactionMode: payload.interactionMode,
        phase: 'paused',
        ...(progress?.stopReason ? { stopReason: progress.stopReason } : {}),
      },
    } }
  }
  const seen = new Set()
  const otherWorkspaces = new Set()
  for (const record of records) {
    const workspace = path.resolve(record.payload.workspaceRoot)
    const key = JSON.stringify([workspace, record.payload.sessionId])
    if (seen.has(key)) continue
    seen.add(key)
    if (record.state === 'succeeded' && !record.result?.truncated) continue
    if (workspace === root) return { state: 'other-session' }
    otherWorkspaces.add(workspace)
  }
  if (otherWorkspaces.size === 1) return { state: 'other-workspace', workspace: [...otherWorkspaces][0] }
  if (otherWorkspaces.size > 1) return { state: 'other-workspaces', workspaces: [...otherWorkspaces].slice(0, 5) }
  return { state: 'missing' }
}

export function abortDurableHostAgentRun(
  requestId,
  { source = '', dataDir = PROJECT_DATA_DIR } = {},
) {
  const id = String(requestId || '').trim()
  const record = readHostAgentRun(dataDir, id)
  if (!record) return abortHostAgent(id, { source })
  if (HOST_RUN_TERMINAL_STATES.has(record.state)) return { ok: false }

  const cancelling = {
    ...record,
    cancelRequested: true,
    cancelSource: String(source || ''),
    updatedAt: nowIso(),
  }
  writeHostAgentRun(dataDir, cancelling)
  const aborted = abortHostAgent(id, { source })
  if (!running.has(id)) {
    const result = { ok: false, content: '', error: '用户已停止本轮', aborted: true }
    const cancelled = {
      ...cancelling,
      state: 'cancelled',
      ownerPid: null,
      completedAt: nowIso(),
      updatedAt: nowIso(),
      result,
    }
    writeHostAgentRun(dataDir, cancelled)
  }
  return { ok: aborted.ok || Boolean(record) }
}

export function recoverDurableHostAgentRuns(
  callbacks = {},
  { dataDir = PROJECT_DATA_DIR, runner = runHostAgentLoop } = {},
) {
  const records = recoverableHostAgentRuns(dataDir)
  for (const record of records) {
    void startDurableHostAgentRun(record.payload, callbacks, {
      dataDir,
      runner,
      recovered: true,
    })
  }
  return { recovered: records.length, requestIds: records.map((record) => record.requestId) }
}
