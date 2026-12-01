import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'host-prewrite-progress-'))
const workspace = path.join(temp, 'workspace')
fs.mkdirSync(workspace, { recursive: true })
fs.writeFileSync(path.join(workspace, 'first.txt'), 'first evidence\n', 'utf8')
fs.writeFileSync(path.join(workspace, 'target.txt'), 'STATUS=pending\n', 'utf8')
const evidenceFiles = Array.from({ length: 18 }, (_, i) => `evidence-${i}.txt`)
for (const file of evidenceFiles) fs.writeFileSync(path.join(workspace, file), `Relevant evidence in ${file}\n`)
fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test.cjs' } }))
fs.writeFileSync(path.join(workspace, 'test.cjs'), `
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  assert.equal(fs.readFileSync('target.txt', 'utf8').trim(), 'STATUS=completed')
`)

process.env.CLAUDE_ORCHESTRATOR_PROJECT_ROOT = process.cwd()
process.env.CLAUDE_ORCHESTRATOR_USER_DATA = path.join(temp, 'user-data')
process.env.WORKBENCH_WORKSPACE = workspace

const store = await import('../server/store.mjs')
store.saveWorkspace(workspace)
store.saveChatSettings({
  model: 'fixture-progress:latest',
  localOllamaModel: 'fixture-progress:latest',
  localModelCatalog: ['fixture-progress:latest'],
  chatEnabledLocalModels: ['fixture-progress:latest'],
  orchestrationMode: 'local-mcp',
  ollamaBase: 'http://ollama-fixture:11434',
})

const {
  classifyHostTurnIntent,
  discoveryAfterMissingPaths,
  findWorkspaceFilesByBasename,
  isExploreOnlyRound,
  isReadOnlyShellCommand,
  missingPathRedirects,
  runHostAgentLoop,
  workProgressNudgeLines,
} = await import('../server/host-agent-loop.mjs')

assert.deepEqual(
  findWorkspaceFilesByBasename(workspace, 'app/missing/first.txt'),
  ['first.txt'],
  'basename walk finds real workspace files without hardcoded path tables',
)
assert.equal(discoveryAfterMissingPaths([
  { tool: 'read_file', errorCode: 'file-not-found', path: 'gone.py', ok: false },
  { tool: 'read_file', path: 'first.txt', ok: true },
]), false)
assert.equal(discoveryAfterMissingPaths([
  { tool: 'read_file', errorCode: 'file-not-found', path: 'gone.py', ok: false },
  { tool: 'glob', path: undefined, ok: true },
]), false)
assert.equal(discoveryAfterMissingPaths([
  { tool: 'read_file', errorCode: 'file-not-found', path: 'gone.py', ok: false },
  { tool: 'mcp__fs__list', ok: true },
]), false)
assert.equal(discoveryAfterMissingPaths([
  { tool: 'read_file', errorCode: 'file-not-found', path: 'gone.py', ok: false },
  { tool: 'glob', ok: true, discoveryPaths: ['existing/gone.py'] },
]), true)
assert.deepEqual(
  missingPathRedirects([
    {
      tool: 'read_file',
      errorCode: 'file-not-found',
      path: 'app/api_server/routes/inference.py',
      ok: false,
      suggestedPaths: ['api_server/routes/inference.py'],
    },
    {
      tool: 'read_file',
      path: 'api_server/routes/inference.py',
      ok: true,
    },
  ]),
  [{
    missing: 'app/api_server/routes/inference.py',
    suggested: ['api_server/routes/inference.py'],
    confirmedRead: ['api_server/routes/inference.py'],
  }],
)
assert.equal(isExploreOnlyRound(
  [{ name: 'code_search' }, { name: 'read_file' }],
  [{ ok: true }, { ok: true, path: 'a.py' }],
), true)
assert.equal(isExploreOnlyRound(
  [{ name: 'code_search' }, { name: 'search_replace' }],
  [{ ok: true }, { ok: true, path: 'a.py' }],
), false)
assert.equal(isExploreOnlyRound(
  [{ name: 'read_file' }, { name: 'run_tests' }],
  [{ ok: true, path: 'a.py' }, { ok: false, errorCode: 'verification-unavailable' }],
), true)
assert.equal(isExploreOnlyRound(
  [{ name: 'todo_write' }],
  [{ ok: true }],
), false, 'todo_write alone is not explore stall')

// 只读 shell 命令与 read_file 同类：写盘后重复 sed/grep 重读必须算探索，不能绕开推进检查。
assert.equal(isReadOnlyShellCommand("sed -n '90,140p' app/user_manager.py"), true)
assert.equal(isReadOnlyShellCommand('grep -n "def get_request_user_filepath" -A 80 app/user_manager.py'), true)
assert.equal(isReadOnlyShellCommand('ls; echo ---; sed -n \'1,50p\' app/user_manager.py'), true)
assert.equal(isReadOnlyShellCommand('git diff --stat'), true)
assert.equal(isReadOnlyShellCommand('sed -i "s/a/b/" app/user_manager.py'), false)
assert.equal(isReadOnlyShellCommand('find . -name x.py -delete'), false)
assert.equal(isReadOnlyShellCommand('sed -n \'1,50p\' app.py > /tmp/out.txt'), false)
assert.equal(isReadOnlyShellCommand('npm test'), false)
assert.equal(isReadOnlyShellCommand('python3 - <<PY\nprint(open("a.py").read())\nPY'), false)
assert.equal(isExploreOnlyRound(
  [{ name: 'run_command', args: { command: "sed -n '1,50p' app.py" } }],
  [{ ok: true }],
), true, 'read-only run_command is exploration')
assert.equal(isExploreOnlyRound(
  [{ name: 'run_command', args: { command: 'npm test' } }],
  [{ ok: true }],
), false, 'successful test command is work, not exploration')
const nudge = workProgressNudgeLines({
  todos: [{ id: '3', title: 'fix漏洞', status: 'in_progress' }],
  toolTrace: [{ tool: 'read_file', ok: true, path: 'src/safe.py' }],
  writtenPaths: ['src/handler.py'],
  verification: { status: 'unavailable', output: 'venv broken' },
})
assert.ok(nudge.some((line) => line.includes('src/safe.py')))
assert.ok(nudge.some((line) => line.includes('src/handler.py')))
assert.ok(nudge.some((line) => line.includes('venv broken')))
assert.ok(!nudge.some((line) => /app\/api_server/.test(line)), 'nudge must not invent project paths')
const { getDurableHostAgentRunStatus, startDurableHostAgentRun } = await import('../server/host-agent-run-manager.mjs')
const originalFetch = globalThis.fetch
const bodies = []
let scenario = 'progress'
let failureCalls = 0
let appliedCalls = 0
let cloudCalls = 0
let pausedCalls = 0
let checkpointPauseCalls = 0

const toolReply = (name, args, id) => new Response(JSON.stringify({
  message: {
    role: 'assistant',
    content: '',
    tool_calls: [{ id, type: 'function', function: { name, arguments: args } }],
  },
  done: true,
}), { status: 200, headers: { 'content-type': 'application/json' } })

const textReply = (content) => new Response(JSON.stringify({
  message: { role: 'assistant', content },
  done: true,
}), { status: 200, headers: { 'content-type': 'application/json' } })

try {
  const cloudProviders = createRequire(import.meta.url)('../server/cloud-providers.cjs')
  const resolveCloud = cloudProviders.resolveEnvForModel
  cloudProviders.resolveEnvForModel = (model, options) => model === 'fixture-cloud-progress'
    ? { model, providerName: 'Fixture Cloud', env: {
        ANTHROPIC_BASE_URL: 'https://cloud-fixture.invalid/v1', ANTHROPIC_API_KEY: 'fixture',
      } }
    : resolveCloud(model, options)
  const work = [
    { id: 'first', title: '更新第一个文件', status: 'pending' },
    { id: 'second', title: '更新第二个文件', status: 'pending' },
    { id: 'verify', title: '验证两个文件', status: 'pending' },
  ]
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith('https://cloud-fixture.invalid/')) {
      const body = JSON.parse(init.body)
      cloudCalls += 1
      if (cloudCalls <= 3) {
        const toolNames = body.tools.map((tool) => tool.function.name)
        for (const name of ['git_status', 'run_command', 'write_file']) assert.ok(!toolNames.includes(name))
        return Response.json({ choices: [{ message: { role: 'assistant', content: '',
          tool_calls: [{ id: `read-${cloudCalls}`, type: 'function',
            function: { name: 'read_file', arguments: JSON.stringify({ path: 'first.txt' }) },
          }] } }] })
      }
      if (cloudCalls === 4) {
        assert.deepEqual(body.tools.map((tool) => tool.function.name), ['propose_plan'])
        assert.match(body.messages.at(-1).content, /评估报告/)
        return Response.json({ choices: [{ message: { role: 'assistant', content: '',
          tool_calls: [{ id: 'propose-evidence', type: 'function',
            function: { name: 'propose_plan', arguments: JSON.stringify({
              objective: '更新记录并验证',
              steps: [{
                id: 'update', title: '更新文件内容', acceptance: '文件记录为 reviewed', evidencePaths: ['./first.txt'],
              }, {
                id: 'verify', title: '运行项目测试', acceptance: '现有检查成功退出', evidencePaths: [],
              }],
            }) },
          }] } }] })
      }
      assert.ok(!body.tools?.length)
      return Response.json({ choices: [{ message: { role: 'assistant', content: '已读取 first.txt，评估发现应保留该文件的实际内容。' } }] })
    }
    if (String(url).endsWith('/api/show')) {
      return new Response(JSON.stringify({
        capabilities: ['tools'],
        model_info: { 'fixture.context_length': 32_768 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (!String(url).endsWith('/api/chat')) throw new Error(`Unexpected URL: ${url}`)
    const body = JSON.parse(init.body)
    if (scenario === 'failure-evidence') {
      failureCalls += 1
      return toolReply('search_replace', { path: 'target.txt' }, `invalid-edit-${failureCalls}`)
    }
    if (scenario === 'repeated-evidence') {
      bodies.push(body)
      return toolReply('read_file', { path: 'first.txt' }, `duplicate-${bodies.length}`)
    }
    if (scenario === 'partial-verification') {
      pausedCalls += 1
      if (pausedCalls === 1) return toolReply('write_file', { path: 'partial.txt', content: 'in place\n' }, 'partial-write')
      return toolReply('todo_write', { items: [
        { id: 'done', title: '写入第一部分', status: 'completed' },
        { id: 'next', title: '完成剩余工作', status: 'in_progress' },
      ] }, `partial-todo-${pausedCalls}`)
    }
    if (scenario === 'checkpoint-pause') {
      checkpointPauseCalls += 1
      if (checkpointPauseCalls === 1) return toolReply('write_file', {
        path: 'saved.txt', content: 'checkpoint evidence\n',
      }, 'saved-write')
      if (checkpointPauseCalls === 2) return toolReply('todo_write', { items: [
        { id: 'next', title: '完成尚未关闭的步骤', status: 'in_progress' },
      ] }, 'saved-todo')
      if (checkpointPauseCalls === 4) return toolReply('read_file', { path: 'old/saved.txt' }, 'missing-path')
      // 缺失路径后若被催促发现，给一次 glob，随后继续重复读以进入无进展暂停
      if (body.messages.some(({ content }) => content?.includes('【路径发现】')) &&
          !body.messages.some(({ role, content }) => role === 'tool' && /"matches"/.test(String(content || '')))) {
        return toolReply('glob', { pattern: '**/saved.txt' }, `discover-${checkpointPauseCalls}`)
      }
      if (checkpointPauseCalls >= 7) {
        assert.ok(
          body.messages.some(({ content }) =>
            content?.includes('【检查结果】') ||
            content?.includes('【路径发现】') ||
            content?.includes('【路径纠正】') ||
            content?.includes('【待办推进】') ||
            content?.includes('【执行进度】')),
          'stall recovery must inject a progress nudge before no-progress pause',
        )
      }
      return toolReply('read_file', { path: 'saved.txt' }, `saved-read-${checkpointPauseCalls}`)
    }
    if (scenario === 'postwrite') {
      appliedCalls += 1
      if (appliedCalls === 1) return toolReply('todo_write', { items: work }, 'plan-three')
      if (appliedCalls === 15) return toolReply('write_file', { path: 'one.txt', content: 'applied\n' }, 'first-write')
      if (appliedCalls === 17) return toolReply('write_file', { path: 'two.txt', content: 'applied\n' }, 'second-write')
      if (appliedCalls === 18) return toolReply('run_tests', {}, 'verify-files')
      if (appliedCalls === 19) return toolReply('todo_write', {
        items: work.map((item) => ({ ...item, status: 'completed' })),
      }, 'complete-three')
      if (appliedCalls >= 20) return textReply('两个文件已经写入，项目测试通过。')
      return toolReply('read_file', { path: evidenceFiles[appliedCalls - 1] }, `read-${appliedCalls}`)
    }
    bodies.push(body)
    if (bodies.length === 1) return toolReply('read_file', { path: 'first.txt' }, 'read-first')
    if (bodies.length === 2) return toolReply('read_file', { path: 'target.txt' }, 'read-target')
    if (bodies.length === 3) {
      return toolReply('search_replace', {
        path: 'target.txt',
        old_string: 'STATUS=pending',
        new_string: 'STATUS=completed',
      }, 'write-target')
    }
    return textReply('目标文件已修改完成。')
  }

  const streamed = []
  const result = await runHostAgentLoop({
    model: 'fixture-progress:latest',
    userLine: '读取必要文件后，把 target.txt 的状态改为 completed 并验证。',
    allowWrites: true,
    autoApplyWrites: true,
    interactionMode: 'agent',
    requireAppliedWrite: true,
    maxTurns: 2,
    requestId: 'fixture-prewrite-progress',
    onDelta: (chunk) => streamed.push(String(chunk)),
  })

  assert.equal(result.ok, true, `${result.error}\n${JSON.stringify(result.toolTrace, null, 2)}`)
  assert.ok(bodies.length > 2, '有新读取证据时，不得在初始轮次上限提前结束')
  assert.match(streamed.join(''), /自动继续：检测到新的工作区证据/)
  assert.match(fs.readFileSync(path.join(workspace, 'target.txt'), 'utf8'), /STATUS=completed/)
  assert.equal(result.verified, true)
  assert.ok(bodies.every((body) => body.tools?.length), '继续执行不得移除原生 tools')

  scenario = 'failure-evidence'
  const failed = await runHostAgentLoop({
    model: 'fixture-progress:latest',
    userLine: '修改 target.txt，但工具参数不完整时必须如实失败。',
    allowWrites: true,
    autoApplyWrites: true,
    interactionMode: 'agent',
    requireAppliedWrite: true,
    maxTurns: 1,
    requestId: 'fixture-failure-evidence',
    onDelta: () => {},
  })
  assert.equal(failed.ok, false)
  assert.match(failed.error, /最近失败证据：search_replace/)
  assert.match(failed.error, /参数无效/)
  assert.equal(failureCalls, 1, '失败调用不能伪装成执行进展并延长轮次')
  scenario = 'repeated-evidence'
  const duplicateStart = bodies.length
  const stalled = await runHostAgentLoop({
    model: 'fixture-progress:latest', userLine: '修复文件并验证。',
    allowWrites: true, autoApplyWrites: true, requireAppliedWrite: true,
    requestId: 'fixture-repeated-evidence', interactionMode: 'agent',
  })
  assert.equal(stalled.errorType, 'no-progress')
  // 重复读取 → 提示 → 证据摘要收口（多给一轮）→ 仍无进展才暂停。
  assert.equal(bodies.length - duplicateStart, 4)
  assert.equal(stalled.toolTrace.filter(({ reusedEvidence }) => reusedEvidence).length, 3)
  assert.ok(bodies.at(-1).messages.some(({ content }) => content?.includes('reusedEvidence')))
  assert.deepEqual(stalled.writtenPaths, [])

  scenario = 'partial-verification'
  fs.writeFileSync(path.join(workspace, 'test.cjs'), `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    assert.equal(fs.readFileSync('partial.txt', 'utf8').trim(), 'in place')
  `)
  const partial = await startDurableHostAgentRun({
    model: 'fixture-progress:latest', userLine: '完成多项修改并验证。',
    requestId: 'fixture-partial-verification', workspaceRoot: workspace,
    allowWrites: true, autoApplyWrites: true, requireAppliedWrite: true,
    interactionMode: 'agent', maxTurns: 3,
  })
  assert.equal(partial.ok, false, '通过检查的部分改动不能标记为整项完成')
  assert.equal(partial.errorType, 'tool-turn-limit')
  assert.ok(pausedCalls > 3)
  assert.equal(partial.execution.verification.status, 'passed')
  assert.equal(partial.execution.verification.exitCode, 0)
  assert.deepEqual(partial.writtenPaths, ['partial.txt'])
  assert.equal(partial.todos[1].status, 'in_progress')
  assert.equal(partial.toolTrace.filter(({ tool }) => tool === 'run_tests').length, 1)

  scenario = 'checkpoint-pause'
  fs.mkdirSync(path.join(workspace, 'old'))
  fs.writeFileSync(path.join(workspace, 'test.cjs'), `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    assert.equal(fs.readFileSync('saved.txt', 'utf8').trim(), 'checkpoint evidence')
  `)
  const afterRepeatedReads = await startDurableHostAgentRun({
    model: 'fixture-progress:latest', userLine: '完成修改并验证。',
    requestId: 'fixture-checkpoint-pause', workspaceRoot: workspace,
    allowWrites: true, autoApplyWrites: true, requireAppliedWrite: true,
    interactionMode: 'agent',
  })
  assert.equal(afterRepeatedReads.errorType, 'no-progress')
  assert.equal(afterRepeatedReads.execution.verification.status, 'passed')
  assert.equal(afterRepeatedReads.toolTrace.filter(({ tool }) => tool === 'run_tests').length, 1)
  const missing = afterRepeatedReads.toolTrace.find(({ errorCode }) => errorCode === 'file-not-found')
  assert.equal(missing.path, 'old/saved.txt')
  assert.match(missing.output, /工作区内同名文件：saved\.txt|已确认存在的同名文件：saved\.txt/)
  assert.match(afterRepeatedReads.error, /确认不存在的路径：old\/saved\.txt/)
  assert.equal(afterRepeatedReads.retryable, true, 'no-progress must remain resumable for task chains')

  const brokenPythonWorkspace = path.join(temp, 'broken-python-workspace')
  fs.mkdirSync(path.join(brokenPythonWorkspace, '.venv', 'bin'), { recursive: true })
  fs.writeFileSync(path.join(brokenPythonWorkspace, '.venv', 'pyvenv.cfg'), '')
  fs.symlinkSync('missing-python', path.join(brokenPythonWorkspace, '.venv', 'bin', 'python'))
  fs.writeFileSync(path.join(brokenPythonWorkspace, 'pytest.ini'), '[pytest]\n')
  store.saveWorkspace(brokenPythonWorkspace)
  checkpointPauseCalls = 0
  const blockedVerification = await startDurableHostAgentRun({
    model: 'fixture-progress:latest', userLine: '完成修改并验证。',
    requestId: 'fixture-checkpoint-broken-python', workspaceRoot: brokenPythonWorkspace,
    allowWrites: true, autoApplyWrites: true, requireAppliedWrite: true,
    interactionMode: 'agent',
  })
  // 验证环境不可用且仍有未完成待办：不得用 verification-unavailable 掐断，应可恢复的 no-progress。
  assert.equal(blockedVerification.errorType, 'no-progress')
  assert.equal(blockedVerification.retryable, true)
  assert.equal(blockedVerification.execution.stopReason.code, 'no-progress')
  assert.equal(blockedVerification.execution.verification.status, 'unavailable')
  assert.match(blockedVerification.error, /没有新的执行证据|验证环境不可用/)
  assert.deepEqual(blockedVerification.writtenPaths, ['saved.txt'])
  assert.equal(blockedVerification.todos[0].status, 'in_progress')
  assert.equal(fs.readFileSync(path.join(brokenPythonWorkspace, 'saved.txt'), 'utf8'), 'checkpoint evidence\n')
  assert.ok(blockedVerification.toolTrace.some(({ tool }) => tool === 'run_tests'))
  store.saveWorkspace(workspace)

  scenario = 'postwrite'
  fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test.cjs' } }))
  fs.writeFileSync(path.join(workspace, 'test.cjs'), `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    for (const file of ['one.txt', 'two.txt']) assert.equal(fs.readFileSync(file, 'utf8').trim(), 'applied')
  `)
  const applied = await runHostAgentLoop({
    model: 'fixture-progress:latest', userLine: '写入两个文件，随后运行现有项目测试。',
    allowWrites: true, autoApplyWrites: true, interactionMode: 'agent',
    requireAppliedWrite: true, maxTurns: 16, requestId: 'fixture-postwrite-progress',
  })
  assert.equal(applied.ok, true, applied.error)
  assert.ok(appliedCalls > 16)
  assert.deepEqual(applied.writtenPaths, ['one.txt', 'two.txt'])
  assert.ok(applied.toolTrace.some((item) => item.tool === 'run_tests' && item.ok))
  assert.ok(applied.todos.every((item) => item.status === 'completed'))

  const assessmentId = 'fixture-cloud-investigation'
  const sessionId = 'fixture-plan-chat'
  const assessed = await startDurableHostAgentRun({
    model: 'fixture-cloud-progress', modelMode: 'claude-code', userLine: '评估项目现状。',
    turnIntent: 'readonly', allowWrites: false, autoApplyWrites: false,
    readOnlyTurn: true, interactionMode: 'agent', requestId: assessmentId, sessionId, workspaceRoot: workspace,
  })
  assert.equal(assessed.ok, true, assessed.error)
  assert.equal(cloudCalls, 5)
  assert.match(assessed.content, /first\.txt/)
  assert.deepEqual(assessed.proposal.steps[0].evidencePaths, ['first.txt'])
  assert.deepEqual(assessed.writtenPaths, [])

  const executionId = 'fixture-bound-plan'
  const execution = {
    requestId: executionId, planId: assessmentId, sessionId, workspaceRoot: workspace,
    model: 'fixture-progress:latest', modelMode: 'local-mcp', userLine: '现在落实这个安排。',
    interactionMode: 'agent', allowWrites: true, autoApplyWrites: true, turnIntent: 'write',
  }
  assert.equal((await startDurableHostAgentRun({ ...execution, sessionId: 'other-session' })).ok, false)
  assert.equal((await startDurableHostAgentRun({ ...execution, workspaceRoot: temp })).ok, false)
  assert.equal((await startDurableHostAgentRun({ ...execution, allowWrites: false })).ok, false)
  const assessment = assessed.proposal
  const pending = assessment.steps.map(({ id, title }) => ({ id, title, status: 'pending' }))
  const halfway = [{ ...pending[0], status: 'completed' }, { ...pending[1], status: 'in_progress' }]

  let calls = 0
  let semanticAnswer = 'APPLY 1'
  let invalidFirst = false
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/show')) return Response.json({ capabilities: ['tools'] })
    assert.match(String(url), /\/api\/chat$/)
    const body = JSON.parse(init.body)
    if (!body.tools?.length) {
      assert.ok(body.format?.properties.route.enum.includes('WRITE'))
      assert.ok(!body.format.properties.route.enum.includes('WRITE RESUME 1'))
      if (invalidFirst) {
        invalidFirst = false
        return textReply('WRITE RESUME 1')
      }
      return textReply(JSON.stringify({ route: semanticAnswer }))
    }
    calls += 1
    if (calls === 1) {
      assert.match(body.messages.at(-1).content, /用户已确认的实施方案/)
      assert.ok(!body.tools.some((tool) => tool.function.name === 'propose_plan'))
      return toolReply('read_file', { path: 'first.txt' }, 'bound-read')
    }
    if (calls === 2) return toolReply('search_replace', {
      path: 'first.txt', old_string: 'first evidence', new_string: 'reviewed',
    }, 'bound-edit')
    if (calls === 3) return toolReply('todo_write', { items: halfway }, 'bound-halfway')
    return Response.json({ error: 'fixture provider disconnected' }, { status: 400 })
  }
  const selection = await classifyHostTurnIntent({ ...execution, proposals: [assessed.proposal] })
  assert.equal(selection.planId, assessmentId)
  const routing = {
    ...execution,
    hasPendingAgentWork: true,
    resumableRuns: [
      { id: executionId, objective: '核对最近一次文件改动' },
      { id: 'fixture-older-task', objective: '完成较早的验证步骤' },
    ],
  }
  semanticAnswer = 'CONTINUE'
  assert.equal((await classifyHostTurnIntent({ ...routing, userLine: '接着处理。' })).intent, 'continue')
  semanticAnswer = 'RESUME 2'
  assert.equal((await classifyHostTurnIntent({ ...routing, userLine: '回到早期的验证。' })).resumeRequestId, 'fixture-older-task')
  semanticAnswer = 'RESUME 3'
  assert.equal((await classifyHostTurnIntent(routing)).ok, false)
  semanticAnswer = 'CLARIFY_RESUME'
  assert.equal((await classifyHostTurnIntent(routing)).clarifyResume, true)
  invalidFirst = true
  semanticAnswer = 'WRITE'
  const repaired = await classifyHostTurnIntent({ ...routing, userLine: '按刚给出的建议落实。' })
  assert.equal(repaired.intent, 'write')
  assert.equal(repaired.resumeRequestId, undefined)
  const interrupted = await startDurableHostAgentRun(execution)
  assert.equal(interrupted.ok, false)
  assert.equal(interrupted.execution.phase, 'paused')
  assert.equal(interrupted.execution.checkpointId, executionId)
  assert.equal(interrupted.execution.verification.status, 'pending')
  assert.deepEqual(interrupted.todos, halfway)
  assert.deepEqual(interrupted.writtenPaths, ['first.txt'])
  assert.equal((await startDurableHostAgentRun({ ...execution, requestId: 'duplicate-plan-run' })).ok, false)

  fs.writeFileSync(path.join(workspace, 'test.cjs'), `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    assert.equal(fs.readFileSync('first.txt', 'utf8').trim(), 'reviewed')
  `)
  const cloudReply = (message) => Response.json({ choices: [{ message: { role: 'assistant', ...message } }] })
  const cloudTool = (id, name, args) => cloudReply({ content: '', tool_calls: [{
    id, type: 'function', function: { name, arguments: JSON.stringify(args) },
  }] })
  let recoveredCalls = 0
  globalThis.fetch = async (url, init = {}) => {
    assert.match(String(url), /^https:\/\/cloud-fixture\.invalid\//)
    const body = JSON.parse(init.body)
    recoveredCalls += 1
    if (recoveredCalls === 1) {
      assert.match(body.messages.at(-1).content, /"id":"update"[^\n]+"status":"completed"/)
      return cloudTool('resume-test', 'run_tests', {})
    }
    if (recoveredCalls === 2) return cloudTool('resume-todo', 'todo_write', {
      items: pending.map(({ id }) => ({ id, status: 'completed' })),
    })
    return cloudReply({ content: '已完成并运行检查。' })
  }
  const resumed = await startDurableHostAgentRun({
    ...execution, model: 'fixture-cloud-progress', modelMode: 'claude-code',
    resumePendingAgentWork: true,
  })
  assert.equal(resumed.ok, true, resumed.error)
  assert.equal(resumed.execution.phase, 'completed')
  assert.equal(resumed.execution.verification.status, 'passed')
  assert.equal(resumed.execution.verification.exitCode, 0)
  assert.ok(resumed.todos.every(({ status }) => status === 'completed'))
  assert.equal(resumed.toolTrace.filter(({ tool }) => tool === 'search_replace').length, 1)
  assert.equal(getDurableHostAgentRunStatus(executionId).attempts, 2)
  const alreadyCompleted = await startDurableHostAgentRun({ ...execution, resumePendingAgentWork: true })
  assert.equal(alreadyCompleted.ok, true)
  assert.equal(recoveredCalls, 3)
  console.log('check-host-prewrite-progress: ok (progress extends; failed tools retain exact evidence without extension)')
} finally {
  globalThis.fetch = originalFetch
  fs.rmSync(temp, { recursive: true, force: true })
}
