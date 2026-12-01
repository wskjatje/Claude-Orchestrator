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
  appendStepSkillFilesToInstruction,
  appendStepMcpsToInstruction,
  appendStepChainMetaToInstruction,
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
}

function emitChainRunStatus() {
  broadcast('orchestration:chain-status', {
    running: chainRunState.running,
    stopRequested: chainRunState.stopRequested,
    pinnedSessionId: chainRunState.pinnedSessionId,
    lastError: chainRunState.lastError,
  })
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

function newRequestId() {
  return `chain-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

const CHAIN_RESULT_PREFIX = 'CHAIN_STEP_RESULT:'
const CHAIN_RESULT_INSTRUCTION =
  '\n\n涉及工作区或 MCP 时，使用已提供的工具取得真实证据；涉及文件变更时，使用 Host 编辑与验证工具。' +
  '最后单独输出一行 CHAIN_STEP_RESULT: {"status":"passed","evidence":"具体完成结果及验收证据"}。' +
  '任何验收未满足、做不到或未验证的情况都用 status 为 failed，并如实写明原因。'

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

async function orchestrationChainLoop() {
  chainRunState.running = true
  chainRunState.stopRequested = false
  chainRunState.lastError = null
  chainRunState.retryCounts = {}
  emitChainRunStatus()

  try {
    const disk0 = loadChatSessionsDisk()
    if (!chainRunState.pinnedSessionId) {
      chainRunState.pinnedSessionId = disk0.activeId || disk0.sessions?.[0]?.id || 's0'
    }
    const settings = loadChatSettings()
    const modelPools = await loadChatModelPools(settings)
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
      if (!loaded.ok || !loaded.state?.steps?.length) {
        chainRunState.lastError = loaded.error || '无可用任务链'
        appendAppLog(`[chain-run] ${chainRunState.lastError}`)
        break
      }

      const state = loaded.state
      const steps = state.steps ?? []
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
        const instruction = String(step.instruction ?? '').trim()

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

        const workspaceDir = state.runWorkspace
        let instructionWithMeta = appendStepChainMetaToInstruction(instruction, step)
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
        const allowedMcpServers = Array.isArray(step.mcps) ? step.mcps : []
        if (workspaceDir !== loadWorkspace()) continue
        chainRunState.activeRequestId = reqId
        const policy = resolveTurnPolicy({ displayLine: instruction, interactionMode: readWorkspaceInteractionMode() })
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
          mcpIntentText: validating ? '' : instruction,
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
          step.execution = { status: 'failed', phase: 'acceptance', evidence: acceptance.evidence, artifacts: mergedWritten }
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

        step.execution = { status: 'passed', evidence: acceptance.evidence, artifacts: mergedWritten }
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
        const pinnedId = chainRunState.pinnedSessionId
        const disk = loadChatSessionsDisk()
        const sessions = Array.isArray(disk.sessions) ? [...disk.sessions] : []
        const sess = sessions.find((s) => s.id === pinnedId)
        if (sess) {
          // 构建 Agent 参与概要
          const agentCounts = {}
          for (const s of steps) {
            const a = String(s.agentName || '').trim()
            if (a) agentCounts[a] = (agentCounts[a] || 0) + 1
          }
          const agentSummary = Object.entries(agentCounts)
            .sort((a, b) => b[1] - a[1])
            .map(([name, count]) => `${name}（${count} 步）`)
            .join('、')
          const statusText = state.status === 'partial_success'
            ? '部分步骤完成，部分步骤失败，请查看具体错误。'
            : '产物可查看对应路径或切换到「任务链」页查看详情。'
          const summary = [
            `【任务链执行完毕】共 ${steps.length} 步${state.status === 'partial_success' ? '（部分完成）' : '全部完成'}。`,
            '',
            `参与 Agent：${agentSummary}`,
            '',
            statusText,
          ].join('\n')
          hist = [
            ...(Array.isArray(sess.history) ? sess.history : []),
            { role: 'assistant', chainRun: true, content: summary, ts: Date.now() },
          ]
          const nextSessions = sessions.map((s) => (s.id === pinnedId ? { ...s, history: hist } : s))
          saveChatSessionsDisk(pinnedId, nextSessions)
        }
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
      return applyWorkspaceWriteFenceItems(workspaceDir, items)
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
        return { ok: true, items: support.collectAgentMarkdownEntries(), error: null }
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
      const basename = typeof args?.[0] === 'string' ? args[0].trim() : ''
      if (!basename || !basename.endsWith('.md') || basename.includes('..') || /[/\\]/.test(basename)) {
        return { ok: false, error: '无效文件名', content: null }
      }
      const skillsDir = path.resolve(path.join(os.homedir(), '.claude', 'skills'))
      const target = path.resolve(path.join(skillsDir, basename))
      if (path.relative(skillsDir, target).startsWith('..')) {
        return { ok: false, error: '路径无效', content: null }
      }
      try {
        if (!fs.existsSync(target)) return { ok: false, error: '文件不存在', content: null }
        return { ok: true, content: fs.readFileSync(target, 'utf8'), error: null }
      } catch (e) {
        return { ok: false, error: e?.message || String(e), content: null }
      }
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
        if (!state || !Array.isArray(state.steps) || !state.steps.length) {
          return { ok: false, error: 'steps 须为非空数组', path: null, state: null }
        }
        const normalized = orchestrationChains.normalizeState({ status: 'idle', steps: state.steps })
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
      const payload = args?.[0] && typeof args[0] === 'object' ? args[0] : {}
      const loaded = loadOrchestrationState()
      if (!loaded.ok || !loaded.state?.steps?.length) {
        return { ok: false, started: false, error: loaded.error || '无可用任务链' }
      }
      const workspace = loadWorkspace()
      if (!workspace) return { ok: false, started: false, error: '未选择工作区' }
      if (loaded.state.runWorkspace && loaded.state.runWorkspace !== workspace) {
        return { ok: false, started: false, error: '请切回此任务链的原工作区后继续' }
      }
      if (payload.resumeOnly === true && loaded.state.runSessionId !== payload.pinnedSessionId) {
        return { ok: false, started: false, error: '当前会话没有可继续的任务链' }
      }
      if (loaded.state.steps.every((step) => step.execution?.status === 'passed')) {
        return { ok: true, started: false, completed: true, error: null }
      }
      const disk = loadChatSessionsDisk()
      const pinned = loaded.state.runSessionId || String(payload.pinnedSessionId ?? '').trim()
        || disk.activeId || disk.sessions?.[0]?.id
      if (!disk.sessions?.some(session => session.id === pinned)) {
        return { ok: false, started: false, error: '绑定的会话不存在，无法读取此任务链的上下文' }
      }
      orchestrationChains.syncOrchestrationChainState({ ...loaded.state, runWorkspace: workspace, runSessionId: pinned })
      chainRunState.pinnedSessionId = pinned
      void orchestrationChainLoop()
      return { ok: true, started: true, error: null }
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
      activeChainId: orchestrationChains.getActiveOrchestrationChainId(),
    }),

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
