#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import {
  hasOwnedActiveHostRun,
  readHostAgentRun,
  writeHostAgentRun,
} from '../server/host-agent-run-store.mjs'
import {
  getDurableHostAgentRunStatus,
  resolveDurableHostContinuation,
  recoverDurableHostAgentRuns,
  startDurableHostAgentRun,
} from '../server/host-agent-run-manager.mjs'

const require = createRequire(import.meta.url)
const { contentFingerprint } = require('../server/edit-engine.cjs')
const {
  finalizeTargetedWorkspaceCheckpoint,
  saveWorkspaceCheckpoint,
} = require('../server/workspace-checkpoint.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'host-bridge-recovery-'))

try {
  const resumeWorkspace = path.join(temp, 'resume-workspace')
  const differentWorkspace = path.join(temp, 'other-workspace')
  const firstRun = {
    requestId: 'source-run', state: 'failed', updatedAt: '2026-01-01T00:01:00Z',
    payload: { sessionId: 'session-a', workspaceRoot: resumeWorkspace, turnIntent: 'write', model: 'local', userLine: '验证原任务' },
    progress: { todos: [{ id: 'step-1', title: '修改', status: 'completed' }, { id: 'step-2', title: '验证', status: 'pending' }] },
    result: { ok: false, errorType: 'tool-turn-limit' },
  }
  writeHostAgentRun(temp, firstRun)
  writeHostAgentRun(temp, { ...firstRun, requestId: 'unrelated-chat', state: 'succeeded',
    updatedAt: '2026-01-01T00:02:00Z', payload: { ...firstRun.payload, turnIntent: 'chat' } })
  const binding = resolveDurableHostContinuation('session-a', resumeWorkspace, { dataDir: temp })
  assert.equal(binding.state, 'resumable')
  assert.equal(binding.run.requestId, 'source-run')
  assert.equal(binding.run.todos[0].status, 'completed')
  assert.equal(resolveDurableHostContinuation('session-b', resumeWorkspace, { dataDir: temp }).state, 'other-session')
  assert.deepEqual(resolveDurableHostContinuation('session-b', differentWorkspace, { dataDir: temp }), {
    state: 'other-workspace', workspace: resumeWorkspace,
  })
  writeHostAgentRun(temp, { ...firstRun, state: 'succeeded', result: { ok: true } })
  assert.equal(resolveDurableHostContinuation('session-a', resumeWorkspace, { dataDir: temp }).state, 'completed')
  writeHostAgentRun(temp, { ...firstRun, progress: { pendingMcpInvocation: { tool: 'mcp__fixture__write' } } })
  assert.equal(resolveDurableHostContinuation('session-a', resumeWorkspace, { dataDir: temp }).state, 'mcp-outcome-unknown')
  const activeId = 'lease-active'
  let release
  const blocked = new Promise((resolve) => { release = resolve })
  const activePromise = startDurableHostAgentRun(
    { requestId: activeId, userLine: '执行任务' },
    {},
    {
      dataDir: temp,
      runner: async () => {
        await blocked
        return { ok: true, content: '已完成' }
      },
    },
  )
  await sleep(20)
  assert.equal(hasOwnedActiveHostRun(temp, process.pid), true, '运行中任务必须阻止看门狗杀进程')
  release()
  assert.equal((await activePromise).ok, true)
  assert.equal(hasOwnedActiveHostRun(temp, process.pid), false, '终态任务不再占用运行租约')

  const recoveryId = 'recover-after-crash'
  writeHostAgentRun(temp, {
    version: 1,
    requestId: recoveryId,
    state: 'running',
    ownerPid: 99999999,
    attempts: 1,
    recovered: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    payload: { requestId: recoveryId, userLine: '继续原任务' },
    result: null,
  })

  let recoveryCalls = 0
  const recovered = recoverDurableHostAgentRuns(
    {},
    {
      dataDir: temp,
      runner: async (payload) => {
        recoveryCalls += 1
        assert.equal(payload.requestId, recoveryId)
        return { ok: true, content: '恢复完成', writtenPaths: ['fixed.txt'], verified: true }
      },
    },
  )
  assert.deepEqual(recovered.requestIds, [recoveryId])

  let status = getDurableHostAgentRunStatus(recoveryId, { dataDir: temp })
  for (let i = 0; i < 40 && status.state === 'running'; i += 1) {
    await sleep(10)
    status = getDurableHostAgentRunStatus(recoveryId, { dataDir: temp })
  }
  assert.equal(status.state, 'succeeded')
  assert.equal(status.recovered, true)
  assert.equal(status.attempts, 2)
  assert.equal(status.result?.content, '恢复完成')
  assert.equal(recoveryCalls, 1)

  const transactionId = 'recover-partial-transaction'
  const transactionWorkspace = path.join(temp, 'workspace')
  fs.mkdirSync(transactionWorkspace, { recursive: true })
  fs.writeFileSync(path.join(transactionWorkspace, 'partial.txt'), 'agent-write')
  const transactionCheckpoint = finalizeTargetedWorkspaceCheckpoint({
    workspaceRoot: transactionWorkspace,
    id: transactionId,
    snapshots: new Map([['partial.txt', {
      before: 'before',
      isNewFile: false,
      originalMode: 0o644,
      lastWrittenFingerprint: contentFingerprint('agent-write'),
    }]]),
  })
  saveWorkspaceCheckpoint(temp, transactionCheckpoint)
  writeHostAgentRun(temp, {
    version: 1,
    requestId: transactionId,
    state: 'running',
    ownerPid: 99999998,
    attempts: 1,
    recovered: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    payload: { requestId: transactionId, userLine: '恢复原任务' },
    progress: { todos: [{ id: 'first', title: '第一步', status: 'completed' }] },
    result: null,
  })
  recoverDurableHostAgentRuns({}, {
    dataDir: temp,
    runner: async (payload) => {
      assert.equal(payload.recoverProgress, true)
      assert.equal(payload.resumeState.todos[0].status, 'completed')
      assert.equal(fs.readFileSync(path.join(transactionWorkspace, 'partial.txt'), 'utf8'), 'agent-write')
      return { ok: true, content: '事务恢复后完成' }
    },
  })
  let transactionStatus = getDurableHostAgentRunStatus(transactionId, { dataDir: temp })
  for (let i = 0; i < 40 && transactionStatus.state === 'running'; i += 1) {
    await sleep(10)
    transactionStatus = getDurableHostAgentRunStatus(transactionId, { dataDir: temp })
  }
  assert.equal(transactionStatus.state, 'succeeded')

  const terminal = readHostAgentRun(temp, recoveryId)
  const duplicate = await startDurableHostAgentRun(
    terminal.payload,
    {},
    {
      dataDir: temp,
      runner: async () => {
        recoveryCalls += 1
        return { ok: false, error: '不应重复执行' }
      },
    },
  )
  assert.equal(duplicate.content, '恢复完成')
  assert.equal(recoveryCalls, 1, '相同 requestId 的终态任务必须幂等')

  const timeoutId = 'resume-same-timeout-request'
  let timeoutCalls = 0
  const timeoutResult = await startDurableHostAgentRun(
    { requestId: timeoutId, userLine: '执行并保留进度' },
    {},
    {
      dataDir: temp,
      runner: async () => {
        timeoutCalls += 1
        return {
          ok: false,
          content: '',
          error: '本地模型响应超时',
          errorType: 'model-timeout',
          retryable: true,
          todos: [{ id: 't1', title: '继续任务', status: 'in_progress' }],
        }
      },
    },
  )
  assert.equal(timeoutResult.retryable, true)
  const timeoutDuplicate = await startDurableHostAgentRun(
    { requestId: timeoutId, userLine: '普通重复提交' },
    {},
    {
      dataDir: temp,
      runner: async () => {
        timeoutCalls += 1
        return { ok: true, content: '不应执行' }
      },
    },
  )
  assert.equal(timeoutDuplicate.errorType, 'model-timeout')
  assert.equal(timeoutCalls, 1, '未显式续作时，超时终态仍保持幂等')
  const timeoutResumed = await startDurableHostAgentRun(
    {
      requestId: timeoutId,
      userLine: '继续原任务',
      resumeTransientFailure: true,
      resumePendingAgentWork: true,
    },
    {},
    {
      dataDir: temp,
      runner: async (payload) => {
        timeoutCalls += 1
        assert.equal(payload.requestId, timeoutId)
        assert.equal(payload.resumePendingAgentWork, true)
        assert.equal(payload.resumeState.todos[0].id, 't1')
        return { ok: true, content: '同一任务已恢复完成', verified: true }
      },
    },
  )
  assert.equal(timeoutResumed.content, '同一任务已恢复完成')
  assert.equal(timeoutCalls, 2)
  const timeoutStatus = getDurableHostAgentRunStatus(timeoutId, { dataDir: temp })
  assert.equal(timeoutStatus.state, 'succeeded')
  assert.equal(timeoutStatus.attempts, 2)

  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const runDev = fs.readFileSync(path.join(root, 'desktop/run-dev.mjs'), 'utf8')
  assert.match(runDev, /hasOwnedActiveHostRun\(PROJECT_DATA_DIR, bridgePid\)/)
  const packagedRuntime = fs.readFileSync(path.join(root, 'desktop/runtime.mjs'), 'utf8')
  assert.match(packagedRuntime, /spawnSupervisedBridge/)
  assert.match(packagedRuntime, /重启并恢复未完成任务/)
  const send = fs.readFileSync(path.join(root, 'web/src/hooks/use-chat-send.ts'), 'utf8')
  assert.match(send, /hostAgentStatus\(\{ requestId: reqId \}\)/)
  assert.match(send, /return await api\.hostAgentPrompt!\(hostPayload\)/)
  assert.match(send, /agentRequestId: reqId/, 'Host requestId must persist with the user message')
  const route = fs.readFileSync(path.join(root, 'web/src/routes/index.tsx'), 'utf8')
  assert.match(route, /findPendingDurableHostRuns\(sessionsRef\.current\)/)
  assert.match(route, /buildRecoveredHostAssistant\(result, item\.modelId, item\.requestId\)/)
  assert.match(route, /api\.hostAgentStatus!\(\{ requestId: item\.requestId \}\)/)
  const recoveryUi = fs.readFileSync(
    path.join(root, 'web/src/lib/durable-host-recovery.ts'),
    'utf8',
  )
  assert.match(recoveryUi, /message\.agentRequestId === item\.requestId|message\.agentRequestId/)
  assert.doesNotMatch(recoveryUi, /setTimeout.*success|assume.*success/i)

  // Use the real store in an isolated database. A shorter, confirmed rewrite
  // must survive both reload and a late save from a tab with the older history.
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { loadChatSessions, saveChatSessions } from './server/store.mjs'
    const msg = (role, ts) => ({ role, ts, content: String(ts) })
    const session = {
      id: 'history-branch', title: 'History', modelId: 'test',
      history: [msg('user', 1), msg('assistant', 2), msg('user', 3), msg('assistant', 4)],
    }
    const save = (entry, historyRewrite) =>
      saveChatSessions({ activeId: session.id, sessions: [entry], historyRewrite })
    const read = () => loadChatSessions().sessions.find((entry) => entry.id === session.id)
    assert.equal(save(session).ok, true)
    const branch = {
      ...session, historyRevision: 1,
      history: [{ ...msg('user', 5), agentRequestId: 'new-run' }],
    }
    const rewrite = { sessionId: session.id, baseRevision: 0, baseLength: 4, baseLastTs: 4, keepUntil: 0 }
    assert.deepEqual(read().history, session.history)
    assert.equal(save(branch, { ...rewrite, baseLastTs: 3 }).ok, false)
    assert.deepEqual(read().history, session.history)
    assert.equal(save(branch, rewrite).ok, true)
    assert.deepEqual(read().history, branch.history)
    assert.equal(save(session).ok, true)
    assert.deepEqual(read().history, branch.history)
    const terminal = { ...branch, history: [...branch.history, msg('assistant', 6)] }
    assert.equal(save(terminal).ok, true)
    assert.equal(read().historyRevision, 1)
    assert.deepEqual(read().history, terminal.history)
    assert.equal(save(branch, rewrite).ok, false)
  `], {
    cwd: root,
    env: { ...process.env, CLAUDE_ORCHESTRATOR_USER_DATA: path.join(temp, 'chat-history') },
  })

  console.log('check-host-bridge-recovery: PASSED')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
