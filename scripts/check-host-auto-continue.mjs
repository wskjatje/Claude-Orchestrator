import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'host-auto-continue-'))
const workspace = path.join(temp, 'workspace')
fs.mkdirSync(workspace, { recursive: true })
// 固定数量只是回归夹具；运行时仅根据 todo 状态判断是否完成。
const taskFiles = Array.from({ length: 6 }, (_, index) => `optimization_${index + 1}.py`)
for (const file of taskFiles) {
  fs.writeFileSync(path.join(workspace, file), 'STATUS = "pending"\n', 'utf8')
}
fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test.cjs' } }))
fs.writeFileSync(path.join(workspace, 'test.cjs'), `
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  for (const file of ${JSON.stringify(taskFiles)}) {
    assert.equal(fs.readFileSync(file, 'utf8').trim(), 'STATUS = "completed"')
  }
`)
process.env.CLAUDE_ORCHESTRATOR_PROJECT_ROOT = process.cwd()
process.env.CLAUDE_ORCHESTRATOR_USER_DATA = path.join(temp, 'user-data')
process.env.WORKBENCH_WORKSPACE = workspace

const store = await import('../server/store.mjs')
store.saveWorkspace(workspace)
store.saveChatSettings({
  model: 'fixture-auto-continue:latest',
  localOllamaModel: 'fixture-auto-continue:latest',
  localModelCatalog: ['fixture-auto-continue:latest'],
  chatEnabledLocalModels: ['fixture-auto-continue:latest'],
  orchestrationMode: 'local-mcp',
  ollamaBase: 'http://ollama-fixture:11434',
})
const {
  commandFailureHint,
  normalizeCodeSearchQuery,
  runHostAgentLoop,
  toolResultKeepForContext,
} = await import('../server/host-agent-loop.mjs')

// 工具结果保留窗口必须随模型上下文缩放：固定 6 条会让大窗口云端模型每轮丢失旧证据，
// 反复 read_file 同一文件（日志实证 deepseek 40 轮读 main.py 21 次）直至轮次耗尽。
assert.equal(toolResultKeepForContext(0, 'cloud'), 6, 'unknown context keeps the default window')
assert.equal(toolResultKeepForContext(16_384, 'ollama'), 4, 'small local window keeps 4 tool results')
assert.equal(toolResultKeepForContext(32_768, 'cloud'), 6, '32k model keeps the base window')
assert.equal(toolResultKeepForContext(128_000, 'cloud'), 18, '128k model keeps far more evidence')
assert.equal(toolResultKeepForContext(200_000, 'cloud'), 24, 'huge window is capped at 24')

// 本地模型把「in 路径」写进检索词的方言：剥离后才是真实检索词。
assert.equal(
  normalizeCodeSearchQuery('def get_request_user_filepath in app/user_manager.py'),
  'def get_request_user_filepath',
)
assert.equal(normalizeCodeSearchQuery('os.walk'), 'os.walk')
assert.equal(normalizeCodeSearchQuery('path in this file mention'), 'path in this file mention')

// 命令失败时附上可执行的替代入口，避免同一条命令反复试错。
assert.match(
  commandFailureHint('python - <<\'PY\'\nprint(1)\nPY', { ok: false, output: 'zsh:1: command not found: python' }),
  /python3/,
)
assert.match(
  commandFailureHint('grep -n def comfy/folder_paths.py', { ok: false, output: 'grep: comfy/folder_paths.py: No such file or directory' }),
  /确认实际路径/,
)
assert.equal(commandFailureHint('make build', { ok: false, output: 'make: *** [build] Error 1' }), '')
assert.equal(commandFailureHint('sed -n 1p a.txt', { ok: true, output: '' }), '')
const originalFetch = globalThis.fetch
const streamed = []
let chatCall = 0

const nativeToolReply = (name, args, id) => new Response(JSON.stringify({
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
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/show')) {
      return new Response(JSON.stringify({
        capabilities: ['tools'],
        model_info: { 'fixture.context_length': 32_768 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (!String(url).endsWith('/api/chat')) throw new Error(`Unexpected URL: ${url}`)
    chatCall += 1
    const body = JSON.parse(init.body)
    if (chatCall === 1) {
      return nativeToolReply('todo_write', {
        items: taskFiles.map((file, index) => ({
          id: `item-${index + 1}`,
          title: `完成 ${file}`,
          status: index === 0 ? 'in_progress' : 'pending',
        })),
      }, 'plan-six-items')
    }
    if (chatCall === 2) {
      return nativeToolReply('search_replace', {
        path: taskFiles[0],
        old_string: 'STATUS = "pending"',
        new_string: 'STATUS = "completed"',
      }, 'edit-first-item')
    }
    if (chatCall === 3) {
      return nativeToolReply('todo_write', {
        items: taskFiles.map((file, index) => ({
          id: `item-${index + 1}`,
          title: `完成 ${file}`,
          status: index === 0 ? 'completed' : index === 1 ? 'in_progress' : 'pending',
        })),
      }, 'mark-first-complete')
    }
    if (chatCall === 4) {
      return textReply('阶段性进展已记录。')
    }
    if (chatCall === 5) {
      assert.equal(Boolean(body.tools?.length), true, 'auto-continue keeps the native tools schema')
      return nativeToolReply('multi_edit', {
          edits: taskFiles.slice(1).map((file) => ({
            path: file,
            old_string: 'STATUS = "pending"',
            new_string: 'STATUS = "completed"',
          })),
      }, 'edit-remaining-items')
    }
    if (chatCall === 6) {
      assert.equal(Boolean(body.tools?.length), true, 'todo completion keeps the native tools schema')
      return nativeToolReply('todo_write', {
          items: taskFiles.map((file, index) => ({
            id: `item-${index + 1}`,
            title: `完成 ${file}`,
            status: 'completed',
          })),
      }, 'complete-all-items')
    }
    return textReply('所有相关文件已修改并验证完成。')
  }

  const result = await runHostAgentLoop({
    model: 'fixture-auto-continue:latest',
    userLine: `完成全部 6 项优化并验证：${taskFiles.join('、')}。`,
    allowWrites: true,
    autoApplyWrites: true,
    interactionMode: 'agent',
    requireAppliedWrite: true,
    maxTurns: 12,
    requestId: 'fixture-auto-continue',
    onDelta: (chunk) => streamed.push(String(chunk)),
  })

  assert.equal(result.ok, true, `${result.error}\n${JSON.stringify(result.toolTrace, null, 2)}`)
  assert.equal(result.verified, true)
  for (const file of taskFiles) {
    assert.match(
      fs.readFileSync(path.join(workspace, file), 'utf8'),
      /STATUS = "completed"/,
      `${file} must be completed before success`,
    )
  }
  assert.ok(chatCall >= 7, 'a reply after item 1 of 6 must not terminate the task')
  assert.match(streamed.join(''), /自动继续：检测到原任务未完成/)
  assert.ok(
    result.toolTrace.some((item) => item.tool === 'multi_edit'),
    'the remaining five items must be edited in the same turn',
  )
  assert.equal(result.todos.every((item) => item.status === 'completed'), true)
  console.log('check-host-auto-continue: ok (1/6 partial reply resumed through all 6 items + verify)')
  const savedPlan = [
    { id: 'stable-first', title: '核对入口', status: 'completed' },
    { id: 'stable-next', title: '汇总建议', status: 'in_progress' },
  ]
  let resumedCalls = 0
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/show')) return Response.json({ capabilities: ['tools'] })
    if (String(url).endsWith('/api/version')) return Response.json({ version: 'fixture' })
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [] })
    assert.match(String(url), /\/api\/chat$/)
    const body = JSON.parse(init.body)
    resumedCalls += 1
    if (resumedCalls === 1) {
      assert.match(body.messages.at(-1).content, /stable-first/)
      assert.ok(body.tools.some((tool) => tool.function.name === 'todo_write'))
      assert.ok(!body.tools.some((tool) => tool.function.name === 'write_file'))
      return nativeToolReply('todo_write', {
        items: [{ id: 'restart', title: '重新开始', status: 'in_progress' }],
      }, 'attempt-to-reset')
    }
    if (resumedCalls === 2) {
      assert.match(body.messages.filter((item) => item.role === 'tool').at(-1).content, /保留原待办/)
      return nativeToolReply('todo_write', {
        items: [{ id: 'stable-next', status: 'completed' }],
      }, 'complete-existing-plan')
    }
    return textReply('已完成项目只读分析。')
  }
  const resumed = await runHostAgentLoop({
    model: 'fixture-auto-continue:latest',
    userLine: '继续核对项目并给出建议',
    allowWrites: false,
    autoApplyWrites: false,
    interactionMode: 'agent',
    resumePendingAgentWork: true,
    resumeState: { todos: savedPlan },
    requestId: 'fixture-readonly-continuation',
  })
  assert.equal(resumed.ok, true, resumed.error)
  assert.deepEqual(resumed.todos.map(({ id, status }) => [id, status]), [
    ['stable-first', 'completed'], ['stable-next', 'completed'],
  ])
  assert.deepEqual(resumed.writtenPaths, [])

  // ── 真实失败轨迹回归 ──────────────────────────────────────────────
  // 2/5 已完成、前两步写过文件之后，连续四轮只有新的只读/搜索结果。
  // 旧判定会把这些新证据当成空转，执行四轮后再次以 no-progress 暂停；
  // 新账本必须让第 3 项接上并继续完成 5/5。
  const resumeFiles = Array.from({ length: 5 }, (_, index) => `step-${index + 1}.txt`)
  for (const file of resumeFiles) {
    fs.writeFileSync(path.join(workspace, file), 'STATUS = "pending"\n', 'utf8')
  }
  fs.writeFileSync(path.join(workspace, 'evidence-0.txt'), 'UNIQUE_ALPHA_TOKEN\n', 'utf8')
  fs.writeFileSync(path.join(workspace, 'evidence-1.txt'), 'UNIQUE_BETA_TOKEN\n', 'utf8')
  fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test.cjs' } }))
  fs.writeFileSync(path.join(workspace, 'test.cjs'), `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    for (const file of ${JSON.stringify(resumeFiles)}) {
      assert.equal(fs.readFileSync(file, 'utf8').trim(), 'STATUS = "completed"')
    }
  `)

  let resumeCalls = 0
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/show')) {
      return Response.json({
        capabilities: ['tools'],
        model_info: { 'fixture.context_length': 32_768 },
      })
    }
    if (String(url).endsWith('/api/version')) return Response.json({ version: 'fixture' })
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [] })
    assert.match(String(url), /\/api\/chat$/)
    resumeCalls += 1
    const body = JSON.parse(init.body)
    const todo = (statuses) => ({
      items: resumeFiles.map((file, index) => ({
        id: `s${index + 1}`,
        title: `完成 ${file}`,
        status: statuses[index],
      })),
    })
    const writeStep = (index) => nativeToolReply('search_replace', {
      path: resumeFiles[index],
      old_string: 'STATUS = "pending"',
      new_string: 'STATUS = "completed"',
    }, `write-${index + 1}-${resumeCalls}`)
    if (resumeCalls === 1) {
      return nativeToolReply('todo_write', todo(['in_progress', 'pending', 'pending', 'pending', 'pending']), 'plan-5')
    }
    if (resumeCalls === 2) return writeStep(0)
    if (resumeCalls === 3) {
      return nativeToolReply('todo_write', todo(['completed', 'in_progress', 'pending', 'pending', 'pending']), 'advance-1')
    }
    if (resumeCalls === 4) return writeStep(1)
    if (resumeCalls === 5) {
      return nativeToolReply('todo_write', todo(['completed', 'completed', 'in_progress', 'pending', 'pending']), 'advance-2')
    }
    // 故障轨迹：下面四轮都只获得新的真实证据，没有新增写入。
    if (resumeCalls === 6) return nativeToolReply('read_file', { path: 'evidence-0.txt' }, 'new-read-1')
    if (resumeCalls === 7) {
      return nativeToolReply('code_search', { query: 'UNIQUE_ALPHA_TOKEN' }, 'new-search-1')
    }
    if (resumeCalls === 8) return nativeToolReply('read_file', { path: 'evidence-1.txt' }, 'new-read-2')
    if (resumeCalls === 9) {
      return nativeToolReply('code_search', { query: 'UNIQUE_BETA_TOKEN' }, 'new-search-2')
    }
    if (resumeCalls === 10) return writeStep(2)
    if (resumeCalls === 11) {
      return nativeToolReply('todo_write', todo(['completed', 'completed', 'completed', 'in_progress', 'pending']), 'advance-3')
    }
    if (resumeCalls === 12) {
      return nativeToolReply('multi_edit', {
        edits: [3, 4].map((index) => ({
          path: resumeFiles[index],
          old_string: 'STATUS = "pending"',
          new_string: 'STATUS = "completed"',
        })),
      }, 'write-rest')
    }
    if (resumeCalls === 13) {
      return nativeToolReply('todo_write', todo(['completed', 'completed', 'completed', 'completed', 'completed']), 'complete-all')
    }
    if (resumeCalls === 14) return nativeToolReply('run_tests', {}, 'verify')
    assert.equal(Boolean(body.tools?.length), true, 'continuing after new evidence must keep native tools')
    return textReply('五项全部完成并验证通过。')
  }

  const afterNewEvidence = await runHostAgentLoop({
    model: 'fixture-auto-continue:latest',
    userLine: `完成 5 项修改并验证：${resumeFiles.join('、')}。`,
    allowWrites: true,
    autoApplyWrites: true,
    interactionMode: 'agent',
    requireAppliedWrite: true,
    maxTurns: 24,
    requestId: 'fixture-resume-after-2-of-5',
    onDelta: () => {},
  })
  assert.equal(afterNewEvidence.ok, true, `${afterNewEvidence.error}\n${JSON.stringify(afterNewEvidence.toolTrace, null, 2)}`)
  assert.equal(afterNewEvidence.verified, true)
  assert.ok(resumeCalls >= 15, 'new read/search evidence after write must not trigger no-progress')
  assert.ok(
    afterNewEvidence.toolTrace.filter(({ tool }) => tool === 'code_search').length >= 2,
    'the two new search rounds must actually execute',
  )
  for (const file of resumeFiles) {
    assert.match(fs.readFileSync(path.join(workspace, file), 'utf8'), /STATUS = "completed"/)
  }
  assert.equal(afterNewEvidence.todos.every(({ status }) => status === 'completed'), true)
  assert.equal(Object.keys(afterNewEvidence.taskProgress?.completed || {}).length, 5)
  assert.equal(afterNewEvidence.taskProgress?.idle?.streak, 0)
  assert.deepEqual(afterNewEvidence.writtenPaths.sort(), [...resumeFiles].sort())
  console.log('check-host-auto-continue: ok (2/5 + four new-evidence rounds resumes to 5/5 without no-progress)')

  // ── 真·续跑验收：先因无进展暂停在 2/5，再从持久化运行记录接回并完成 ──
  // 这是用户报告的真实路径：不是同一次调用里继续，而是「继续」新建一轮，
  // 由 startDurableHostAgentRun 从 progress.taskProgress 恢复待办、证据和写入记录。
  const resumeWorkspace = path.join(temp, 'durable-resume-workspace')
  fs.mkdirSync(resumeWorkspace, { recursive: true })
  const durableFiles = Array.from({ length: 5 }, (_, index) => `rstep-${index + 1}.txt`)
  for (const file of durableFiles) {
    fs.writeFileSync(path.join(resumeWorkspace, file), 'STATUS = "pending"\n', 'utf8')
  }
  fs.writeFileSync(path.join(resumeWorkspace, 'revidence-0.txt'), 'UNIQUE_ALPHA_TOKEN\n', 'utf8')
  fs.writeFileSync(path.join(resumeWorkspace, 'revidence-1.txt'), 'UNIQUE_BETA_TOKEN\n', 'utf8')
  const durableTest = (files) => `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    for (const file of ${JSON.stringify(files)}) {
      assert.equal(fs.readFileSync(file, 'utf8').trim(), 'STATUS = "completed"')
    }
  `
  fs.writeFileSync(path.join(resumeWorkspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test.cjs' } }))
  fs.writeFileSync(path.join(resumeWorkspace, 'test.cjs'), durableTest(durableFiles.slice(0, 2)))
  store.saveWorkspace(resumeWorkspace)

  const { resolveDurableHostContinuation, startDurableHostAgentRun } = await import('../server/host-agent-run-manager.mjs')
  const durableTodo = (statuses) => ({
    items: durableFiles.map((file, index) => ({
      id: `d${index + 1}`,
      title: `完成 ${file}`,
      status: statuses[index],
    })),
  })
  const durableWrite = (index, id) => nativeToolReply('search_replace', {
    path: durableFiles[index],
    old_string: 'STATUS = "pending"',
    new_string: 'STATUS = "completed"',
  }, id)

  let phaseOneCalls = 0
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/show')) {
      return Response.json({ capabilities: ['tools'], model_info: { 'fixture.context_length': 32_768 } })
    }
    if (String(url).endsWith('/api/version')) return Response.json({ version: 'fixture' })
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [] })
    assert.match(String(url), /\/api\/chat$/)
    phaseOneCalls += 1
    if (phaseOneCalls === 1) {
      return nativeToolReply('todo_write', durableTodo(['in_progress', 'pending', 'pending', 'pending', 'pending']), 'p1-plan')
    }
    if (phaseOneCalls === 2) return durableWrite(0, 'p1-write-1')
    if (phaseOneCalls === 3) {
      return nativeToolReply('todo_write', durableTodo(['completed', 'in_progress', 'pending', 'pending', 'pending']), 'p1-advance-1')
    }
    if (phaseOneCalls === 4) return durableWrite(1, 'p1-write-2')
    if (phaseOneCalls === 5) {
      return nativeToolReply('todo_write', durableTodo(['completed', 'completed', 'in_progress', 'pending', 'pending']), 'p1-advance-2')
    }
    // 之后的每一轮都重复同一份证据：应触发 no-progress 暂停并保存 2/5 检查点。
    return nativeToolReply('read_file', { path: 'revidence-0.txt' }, `p1-repeat-${phaseOneCalls}`)
  }
  const phaseOne = await startDurableHostAgentRun({
    model: 'fixture-auto-continue:latest',
    userLine: `完成 5 项修改并验证：${durableFiles.join('、')}。`,
    requestId: 'fixture-durable-2-of-5',
    sessionId: 'fixture-durable-session',
    workspaceRoot: resumeWorkspace,
    allowWrites: true,
    autoApplyWrites: true,
    requireAppliedWrite: true,
    interactionMode: 'agent',
    maxTurns: 30,
  })
  assert.equal(phaseOne.ok, false, '第一阶段必须暂停在 2/5')
  assert.equal(phaseOne.errorType, 'no-progress', phaseOne.error)
  assert.equal(phaseOne.retryable, true)
  assert.equal(phaseOne.todos.filter(({ status }) => status === 'completed').length, 2)
  assert.equal(phaseOne.taskProgress?.version, 1, '暂停时账本必须随运行记录落盘')
  assert.equal(Object.keys(phaseOne.taskProgress?.completed || {}).length, 2)
  assert.ok(Object.keys(phaseOne.taskProgress?.evidence || {}).length >= 2, '前两步的证据必须保留')
  assert.deepEqual(phaseOne.writtenPaths.sort(), durableFiles.slice(0, 2).sort())

  const continuation = resolveDurableHostContinuation('fixture-durable-session', resumeWorkspace)
  assert.equal(continuation.state, 'resumable')
  assert.equal(continuation.run.requestId, 'fixture-durable-2-of-5')
  assert.equal(continuation.run.execution.stopReason.code, 'no-progress')
  assert.equal(continuation.run.execution.interactionMode, 'agent')
  assert.equal(continuation.run.todos.filter(({ status }) => status === 'completed').length, 2)
  assert.equal(continuation.run.taskProgress.idleLimit, 2)
  assert.ok(
    Object.values(continuation.run.taskProgress.evidenceCounts).filter((count) => count > 0).length >= 2,
    '续跑入口必须能看到前两步的证据计数',
  )

  fs.writeFileSync(path.join(resumeWorkspace, 'test.cjs'), durableTest(durableFiles))

  let phaseTwoCalls = 0
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/show')) {
      return Response.json({ capabilities: ['tools'], model_info: { 'fixture.context_length': 32_768 } })
    }
    if (String(url).endsWith('/api/version')) return Response.json({ version: 'fixture' })
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [] })
    assert.match(String(url), /\/api\/chat$/)
    phaseTwoCalls += 1
    const body = JSON.parse(init.body)
    if (phaseTwoCalls === 1) {
      const prompt = body.messages.at(-1).content
      assert.match(prompt, /继续/)
      assert.match(prompt, /已保存任务计划/)
      assert.match(prompt, /"d3","title":"完成 rstep-3\.txt","status":"in_progress"/)
      // 续跑交接：已落盘文件与已完成项必须直接告诉模型，避免从头重读重做。
      assert.match(prompt, /【续作状态】/, 'resume prompt must hand over settled work')
      assert.match(prompt, /上次已写入并保留在工作区：.*rstep-1\.txt/, 'resume prompt lists applied files')
      assert.match(prompt, /已完成项不要重做/, 'resume prompt forbids redoing completed steps')
      return nativeToolReply('code_search', { query: 'UNIQUE_ALPHA_TOKEN' }, 'p2-search-alpha')
    }
    if (phaseTwoCalls === 2) return nativeToolReply('read_file', { path: 'revidence-0.txt' }, 'p2-read-0')
    if (phaseTwoCalls === 3) return nativeToolReply('code_search', { query: 'UNIQUE_BETA_TOKEN' }, 'p2-search-beta')
    if (phaseTwoCalls === 4) return nativeToolReply('read_file', { path: 'revidence-1.txt' }, 'p2-read-1')
    if (phaseTwoCalls === 5) return durableWrite(2, 'p2-write-3')
    if (phaseTwoCalls === 6) {
      return nativeToolReply('todo_write', durableTodo(['completed', 'completed', 'completed', 'in_progress', 'pending']), 'p2-advance-3')
    }
    if (phaseTwoCalls === 7) {
      return nativeToolReply('multi_edit', {
        edits: [3, 4].map((index) => ({
          path: durableFiles[index],
          old_string: 'STATUS = "pending"',
          new_string: 'STATUS = "completed"',
        })),
      }, 'p2-write-rest')
    }
    if (phaseTwoCalls === 8) {
      return nativeToolReply('todo_write', durableTodo(['completed', 'completed', 'completed', 'completed', 'completed']), 'p2-complete')
    }
    if (phaseTwoCalls === 9) return nativeToolReply('run_tests', {}, 'p2-verify')
    assert.equal(Boolean(body.tools?.length), true, 'resumed run must keep native tools')
    return textReply('续跑后五项全部完成并验证通过。')
  }
  const phaseTwo = await startDurableHostAgentRun({
    model: 'fixture-auto-continue:latest',
    userLine: '继续',
    requestId: 'fixture-durable-2-of-5',
    sessionId: 'fixture-durable-session',
    workspaceRoot: resumeWorkspace,
    allowWrites: true,
    autoApplyWrites: true,
    requireAppliedWrite: true,
    interactionMode: 'agent',
    resumePendingAgentWork: true,
    maxTurns: 24,
  })
  assert.equal(phaseTwo.ok, true, `${phaseTwo.error}\n${JSON.stringify(phaseTwo.toolTrace, null, 2)}`)
  assert.equal(phaseTwo.verified, true)
  assert.ok(phaseTwoCalls >= 9, 'resumed run must actually execute the remaining steps')
  assert.equal(
    phaseTwo.toolTrace.filter(({ tool, path: file, previousAttempt }) =>
      !previousAttempt && tool === 'search_replace' &&
      durableFiles.slice(0, 2).includes(String(file || ''))).length,
    0,
    '续跑后已落盘的前两步不能重复写入',
  )
  for (const file of durableFiles) {
    assert.match(fs.readFileSync(path.join(resumeWorkspace, file), 'utf8'), /STATUS = "completed"/)
  }
  assert.equal(phaseTwo.todos.every(({ status }) => status === 'completed'), true)
  assert.deepEqual(phaseTwo.writtenPaths.sort(), [...durableFiles].sort())
  assert.equal(resolveDurableHostContinuation('fixture-durable-session', resumeWorkspace).state, 'completed')
  console.log('check-host-auto-continue: ok (durable 2/5 pause resumes once to 5/5 with writes applied once)')

  // ── 本地模型“只说明要读某段、不发起工具调用”的恢复回归 ──────────────
  // 轨迹：读了 60-69 行后，模型只在正文说“需要向上滚动查看 1 到 40 行”，
  // 连续多轮不调用工具。旧实现只能不断催办并在第 6 轮以 no-progress 暂停；
  // 新实现由 Host 按自述区间代执行 read_file，并把真实内容回填后继续推进。
  const narrationWorkspace = path.join(temp, 'narration-workspace')
  fs.mkdirSync(path.join(narrationWorkspace, 'app'), { recursive: true })
  const narrationLines = Array.from({ length: 80 }, (_, index) => {
    if (index === 39) return 'VULNERABLE = True'
    return `LINE-${String(index + 1).padStart(4, '0')}`
  })
  fs.writeFileSync(path.join(narrationWorkspace, 'app/user_manager.py'), `${narrationLines.join('\n')}\n`)
  fs.writeFileSync(path.join(narrationWorkspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test.cjs' } }))
  fs.writeFileSync(path.join(narrationWorkspace, 'test.cjs'), `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    assert.match(fs.readFileSync('app/user_manager.py', 'utf8'), /VULNERABLE = False/)
  `)
  store.saveWorkspace(narrationWorkspace)

  let narrationCalls = 0
  const narrationPlan = (statuses) => ({
    items: [
      { id: 'n1', title: '修复路径遍历漏洞', status: statuses[0] },
      { id: 'n2', title: '统一验证', status: statuses[1] },
    ],
  })
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/show')) {
      return Response.json({ capabilities: ['tools'], model_info: { 'fixture.context_length': 32_768 } })
    }
    if (String(url).endsWith('/api/version')) return Response.json({ version: 'fixture' })
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [] })
    assert.match(String(url), /\/api\/chat$/)
    narrationCalls += 1
    const body = JSON.parse(init.body)
    if (narrationCalls === 1) {
      return nativeToolReply('todo_write', narrationPlan(['in_progress', 'pending']), 'n-plan')
    }
    if (narrationCalls === 2) {
      return nativeToolReply('read_file', { path: 'app/user_manager.py', offset: 59, limit: 10 }, 'n-read-tail')
    }
    if (narrationCalls === 3) {
      // 纯叙述：没有 tool_calls，只说明要看 1-40 行。
      return textReply('由于 read_file 的 content 已经包含了 60-69 行，我需要向上滚动查看 1 到 40 行之间的内容。')
    }
    if (narrationCalls === 4) {
      const prompt = String(body.messages.at(-1).content)
      assert.match(prompt, /已代执行 read_file/, 'Host must execute the narrated read')
      assert.match(prompt, /LINE-0001/, 'assisted read must return real file content')
      // 重复同一段叙述：不得再次代读，只能推进到下一步。
      return textReply('由于 read_file 的 content 已经包含了 60-69 行，我需要向上滚动查看 1 到 40 行之间的内容。')
    }
    if (narrationCalls === 5) {
      return nativeToolReply('search_replace', {
        path: 'app/user_manager.py',
        old_string: 'VULNERABLE = True',
        new_string: 'VULNERABLE = False',
      }, 'n-fix')
    }
    if (narrationCalls === 6) {
      return nativeToolReply('todo_write', narrationPlan(['completed', 'in_progress']), 'n-advance')
    }
    if (narrationCalls === 7) return nativeToolReply('run_tests', {}, 'n-verify')
    if (narrationCalls === 8) {
      return nativeToolReply('todo_write', narrationPlan(['completed', 'completed']), 'n-complete')
    }
    return textReply('路径遍历已修复并验证通过。')
  }
  const narrated = await runHostAgentLoop({
    model: 'fixture-auto-continue:latest',
    userLine: '修复 app/user_manager.py 的路径遍历漏洞并验证',
    allowWrites: true,
    autoApplyWrites: true,
    interactionMode: 'agent',
    requireAppliedWrite: true,
    maxTurns: 16,
    requestId: 'fixture-narrated-read',
    onDelta: (chunk) => streamed.push(String(chunk)),
  })
  assert.equal(narrated.ok, true, `${narrated.error}\n${JSON.stringify(narrated.toolTrace, null, 2)}`)
  const assistedReads = narrated.toolTrace.filter(({ detail }) => detail === 'auto-narration-read')
  assert.equal(assistedReads.length, 1, '同一自述区间只代读一次')
  assert.deepEqual(
    { offset: assistedReads[0].args.offset, limit: assistedReads[0].args.limit },
    { offset: 0, limit: 40 },
    '代读必须使用模型自述的区间',
  )
  assert.match(streamed.join(''), /已按模型说明代为读取/)
  for (const entry of narrated.toolTrace) {
    assert.equal(entry.detail === 'auto-narration-read' ? entry.ok : true, true)
  }
  assert.match(fs.readFileSync(path.join(narrationWorkspace, 'app/user_manager.py'), 'utf8'), /VULNERABLE = False/)
  assert.equal(narrated.todos.every(({ status }) => status === 'completed'), true)
  assert.equal(narrated.verified, true)
  console.log('check-host-auto-continue: ok (narrated read range is executed once, then task resumes)')

  // ── 真实日志里的两种叙述形态 ─────────────────────────────────────
  // 1) 「我需要查看 35 行到 340 行之间的内容」——行号两端都带「行」，旧正则不匹配；
  // 2) 只有 thinking、content 为空；或「接下来我将继续向下搜索」这类只有方向的说明。
  // 这些轮次都必须由 Host 代读真实内容，不能累计成「连续 6 次只说明后续工作」。
  const narrationWorkspace2 = path.join(temp, 'narration-workspace-2')
  fs.mkdirSync(path.join(narrationWorkspace2, 'app'), { recursive: true })
  const userManagerLines = Array.from({ length: 500 }, (_, index) => {
    if (index === 468) return 'VULNERABLE = True'
    return `LINE-${String(index + 1).padStart(4, '0')}`
  })
  fs.writeFileSync(path.join(narrationWorkspace2, 'app/user_manager.py'), `${userManagerLines.join('\n')}\n`)
  fs.writeFileSync(path.join(narrationWorkspace2, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test.cjs' } }))
  fs.writeFileSync(path.join(narrationWorkspace2, 'test.cjs'), `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    assert.match(fs.readFileSync('app/user_manager.py', 'utf8'), /VULNERABLE = False/)
  `)
  store.saveWorkspace(narrationWorkspace2)

  const thinkingOnlyReply = (thinking) => new Response(JSON.stringify({
    message: { role: 'assistant', content: '', thinking },
    done: true,
  }), { status: 200, headers: { 'content-type': 'application/json' } })

  let narrationCalls2 = 0
  const plan2 = (statuses) => ({
    items: [
      { id: 'm1', title: '修复路径遍历漏洞', status: statuses[0] },
      { id: 'm2', title: '统一验证', status: statuses[1] },
    ],
  })
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/show')) {
      return Response.json({ capabilities: ['tools'], model_info: { 'fixture.context_length': 32_768 } })
    }
    if (String(url).endsWith('/api/version')) return Response.json({ version: 'fixture' })
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [] })
    assert.match(String(url), /\/api\/chat$/)
    narrationCalls2 += 1
    const body = JSON.parse(init.body)
    if (narrationCalls2 === 1) return nativeToolReply('todo_write', plan2(['in_progress', 'pending']), 'm-plan')
    if (narrationCalls2 === 2) {
      return nativeToolReply('read_file', { path: 'app/user_manager.py', offset: 0, limit: 200 }, 'm-read-head')
    }
    if (narrationCalls2 === 3) {
      // 两端都带「行」的真实写法；只有 thinking、没有正文。
      return thinkingOnlyReply('我需要查看 300 行到 460 行之间的内容，确认路径拼接方式。<channel|>')
    }
    if (narrationCalls2 === 4) {
      const prompt = String(body.messages.at(-1).content)
      assert.match(prompt, /已代执行 read_file/, 'thinking-only narration must still trigger the assisted read')
      assert.match(prompt, /LINE-0300/, 'the assisted read must return the narrated range')
      return textReply('接下来我将继续向下搜索是否存在不安全的路径拼接。')
    }
    if (narrationCalls2 === 5) {
      const prompt = String(body.messages.at(-1).content)
      assert.match(prompt, /已代执行 read_file/, 'direction-only narration must trigger the next contiguous read')
      assert.match(prompt, /VULNERABLE = True/, 'the assisted read must reach the vulnerable line')
      return nativeToolReply('search_replace', {
        path: 'app/user_manager.py',
        old_string: 'VULNERABLE = True',
        new_string: 'VULNERABLE = False',
      }, 'm-fix')
    }
    if (narrationCalls2 === 6) return nativeToolReply('todo_write', plan2(['completed', 'in_progress']), 'm-advance')
    if (narrationCalls2 === 7) return nativeToolReply('run_tests', {}, 'm-verify')
    if (narrationCalls2 === 8) return nativeToolReply('todo_write', plan2(['completed', 'completed']), 'm-complete')
    return textReply('路径遍历已修复并验证通过。')
  }
  const narrated2 = await runHostAgentLoop({
    model: 'fixture-auto-continue:latest',
    userLine: '修复 app/user_manager.py 的路径遍历漏洞并验证',
    allowWrites: true,
    autoApplyWrites: true,
    interactionMode: 'agent',
    requireAppliedWrite: true,
    maxTurns: 16,
    requestId: 'fixture-narrated-read-thinking',
    onDelta: (chunk) => streamed.push(String(chunk)),
  })
  assert.equal(narrated2.ok, true, `${narrated2.error}\n${JSON.stringify(narrated2.toolTrace, null, 2)}`)
  const assisted2 = narrated2.toolTrace.filter(({ detail }) => detail === 'auto-narration-read')
  assert.equal(assisted2.length, 2, 'thinking 区间 + 方向续读各代读一次')
  assert.deepEqual(
    assisted2.map(({ args }) => [args.offset, args.limit]),
    [[299, 161], [460, 400]],
    '代读必须落在自述区间与其后的相邻未读区间',
  )
  assert.equal(narrated2.todos.every(({ status }) => status === 'completed'), true)
  assert.match(fs.readFileSync(path.join(narrationWorkspace2, 'app/user_manager.py'), 'utf8'), /VULNERABLE = False/)
  console.log('check-host-auto-continue: ok (「N 行到 M 行」与 thinking/方向续读都会代读真实内容)')

  // ── prompt 占满窗口（输出被挤空）不能被算成「只说不做」 ─────────────
  // 日志实证：gemma4:26b 的 prompt 7975 tok / 8192，只剩 217 tok 输出，
  // 这些轮次没有正文也没有 tool_calls。旧逻辑把它们计入 6 次空转后暂停。
  // 新逻辑识别「输入+输出≈窗口」后强制压缩，不消耗空转预算。
  const starvedWorkspace = path.join(temp, 'starved-workspace')
  fs.mkdirSync(path.join(starvedWorkspace, 'app'), { recursive: true })
  fs.writeFileSync(path.join(starvedWorkspace, 'app/worker.py'), 'STATUS = "pending"\n')
  fs.writeFileSync(path.join(starvedWorkspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test.cjs' } }))
  fs.writeFileSync(path.join(starvedWorkspace, 'test.cjs'), `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    assert.match(fs.readFileSync('app/worker.py', 'utf8'), /STATUS = "completed"/)
  `)
  store.saveWorkspace(starvedWorkspace)

  const starvedReply = (extra = {}) => new Response(JSON.stringify({
    message: { role: 'assistant', content: '', thinking: extra.thinking || '' },
    done: true,
    prompt_eval_count: 16_360,
    eval_count: 20,
  }), { status: 200, headers: { 'content-type': 'application/json' } })

  let starvedCalls = 0
  const starvedPlan = (statuses) => ({
    items: [
      { id: 'w1', title: '补齐错误处理', status: statuses[0] },
      { id: 'w2', title: '统一验证', status: statuses[1] },
    ],
  })
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/show')) {
      return Response.json({ capabilities: ['tools'], model_info: { 'fixture.context_length': 32_768 } })
    }
    if (String(url).endsWith('/api/version')) return Response.json({ version: 'fixture' })
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [] })
    assert.match(String(url), /\/api\/chat$/)
    starvedCalls += 1
    const body = JSON.parse(init.body)
    if (starvedCalls === 1) return nativeToolReply('todo_write', starvedPlan(['in_progress', 'pending']), 'w-plan')
    if (starvedCalls === 2) return nativeToolReply('read_file', { path: 'app/worker.py' }, 'w-read')
    // 两轮「输入已占满窗口」：没有正文、没有 tool_calls。
    if (starvedCalls === 3 || starvedCalls === 4) return starvedReply({ thinking: '上下文已经很满，我先整理下一步。' })
    if (starvedCalls === 5) {
      assert.equal(Boolean(body.tools?.length), true, '上下文恢复后仍保留原生 tools')
      return nativeToolReply('search_replace', {
        path: 'app/worker.py',
        old_string: 'STATUS = "pending"',
        new_string: 'STATUS = "completed"',
      }, 'w-fix')
    }
    if (starvedCalls === 6) return nativeToolReply('todo_write', starvedPlan(['completed', 'in_progress']), 'w-advance')
    if (starvedCalls === 7) return nativeToolReply('run_tests', {}, 'w-verify')
    if (starvedCalls === 8) return nativeToolReply('todo_write', starvedPlan(['completed', 'completed']), 'w-complete')
    return textReply('错误处理已补齐并验证通过。')
  }
  const starved = await runHostAgentLoop({
    model: 'fixture-auto-continue:latest',
    userLine: '补齐 app/worker.py 的错误处理并验证',
    allowWrites: true,
    autoApplyWrites: true,
    interactionMode: 'agent',
    requireAppliedWrite: true,
    maxTurns: 16,
    requestId: 'fixture-context-starved',
    onDelta: (chunk) => streamed.push(String(chunk)),
  })
  assert.equal(starved.ok, true, `${starved.error}\n${JSON.stringify(starved.toolTrace, null, 2)}`)
  assert.match(streamed.join(''), /上下文窗口已满/)
  assert.doesNotMatch(starved.error || '', /连续 \d+ 次只说明后续工作/)
  assert.match(fs.readFileSync(path.join(starvedWorkspace, 'app/worker.py'), 'utf8'), /STATUS = "completed"/)
  console.log('check-host-auto-continue: ok (prompt 占满窗口时按上下文压缩恢复，且不消耗空转预算)')

  // ── 已读结果被清空后的重读不能算「重复读取」 ───────────────────────
  // 日志实证：gemma4:26b 反复读 app/user_manager.py 的 0/100/125 行，
  // 较早的结果已被 clearStaleToolResults 清空；旧逻辑把这些轮次记成空转 2/2 后暂停。
  const evictedWorkspace = path.join(temp, 'evicted-workspace')
  fs.mkdirSync(path.join(evictedWorkspace, 'app'), { recursive: true })
  const bigLines = Array.from({ length: 400 }, (_, index) => `LINE-${String(index + 1).padStart(4, '0')}`)
  bigLines[0] = 'STATUS = "pending"'
  fs.writeFileSync(path.join(evictedWorkspace, 'app/big.py'), `${bigLines.join('\n')}\n`)
  fs.writeFileSync(path.join(evictedWorkspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test.cjs' } }))
  fs.writeFileSync(path.join(evictedWorkspace, 'test.cjs'), `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    assert.match(fs.readFileSync('app/big.py', 'utf8'), /STATUS = "completed"/)
  `)
  store.saveWorkspace(evictedWorkspace)

  const evictedReads = [0, 50, 100, 150, 200, 250, 300]
  let evictedCalls = 0
  const evictedPlan = (statuses) => ({
    items: [
      { id: 'e1', title: '修复 app/big.py', status: statuses[0] },
      { id: 'e2', title: '统一验证', status: statuses[1] },
    ],
  })
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/show')) {
      return Response.json({ capabilities: ['tools'], model_info: { 'fixture.context_length': 32_768 } })
    }
    if (String(url).endsWith('/api/version')) return Response.json({ version: 'fixture' })
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [] })
    assert.match(String(url), /\/api\/chat$/)
    evictedCalls += 1
    if (evictedCalls === 1) return nativeToolReply('todo_write', evictedPlan(['in_progress', 'pending']), 'e-plan')
    if (evictedCalls <= 8) {
      const offset = evictedReads[evictedCalls - 2]
      return nativeToolReply('read_file', { path: 'app/big.py', offset, limit: 50 }, `e-read-${offset}`)
    }
    // 前三个范围早已被清空/压缩：重新读回是在恢复上下文，不是空转。
    if (evictedCalls <= 11) {
      const offset = evictedReads[evictedCalls - 9]
      return nativeToolReply('read_file', { path: 'app/big.py', offset, limit: 50 }, `e-reread-${offset}`)
    }
    if (evictedCalls === 12) {
      return nativeToolReply('search_replace', {
        path: 'app/big.py',
        old_string: 'STATUS = "pending"',
        new_string: 'STATUS = "completed"',
      }, 'e-fix')
    }
    if (evictedCalls === 13) return nativeToolReply('todo_write', evictedPlan(['completed', 'in_progress']), 'e-advance')
    if (evictedCalls === 14) return nativeToolReply('run_tests', {}, 'e-verify')
    if (evictedCalls === 15) return nativeToolReply('todo_write', evictedPlan(['completed', 'completed']), 'e-complete')
    return textReply('已修复并验证通过。')
  }
  const evicted = await runHostAgentLoop({
    model: 'fixture-auto-continue:latest',
    userLine: '修复 app/big.py 的越界读取并验证',
    allowWrites: true,
    autoApplyWrites: true,
    interactionMode: 'agent',
    requireAppliedWrite: true,
    maxTurns: 20,
    requestId: 'fixture-evicted-reread',
    onDelta: (chunk) => streamed.push(String(chunk)),
  })
  assert.equal(evicted.ok, true, `${evicted.error}\n${JSON.stringify(evicted.toolTrace, null, 2)}`)
  assert.doesNotMatch(evicted.error || '', /重复读取后|空转 \d\/\d/)
  assert.equal(
    evicted.toolTrace.filter(({ tool }) => tool === 'read_file').length,
    10,
    '7 次不同范围 + 3 次清空后的重读都应真正执行',
  )
  assert.match(fs.readFileSync(path.join(evictedWorkspace, 'app/big.py'), 'utf8'), /STATUS = "completed"/)
  console.log('check-host-auto-continue: ok (被清空后的重读是恢复上下文，不消耗空转预算)')

  // ── 仍在窗口里的重复读取：给出证据摘要收口，而不是直接暂停 ──────────
  const digestWorkspace = path.join(temp, 'digest-workspace')
  fs.mkdirSync(path.join(digestWorkspace, 'app'), { recursive: true })
  fs.writeFileSync(path.join(digestWorkspace, 'app/tiny.py'), 'STATUS = "pending"\n')
  fs.writeFileSync(path.join(digestWorkspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test.cjs' } }))
  fs.writeFileSync(path.join(digestWorkspace, 'test.cjs'), `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    assert.match(fs.readFileSync('app/tiny.py', 'utf8'), /STATUS = "completed"/)
  `)
  store.saveWorkspace(digestWorkspace)

  let digestCalls = 0
  const digestPlan = (statuses) => ({
    items: [
      { id: 'd1', title: '修复 app/tiny.py', status: statuses[0] },
      { id: 'd2', title: '统一验证', status: statuses[1] },
    ],
  })
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/show')) {
      return Response.json({ capabilities: ['tools'], model_info: { 'fixture.context_length': 32_768 } })
    }
    if (String(url).endsWith('/api/version')) return Response.json({ version: 'fixture' })
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [] })
    assert.match(String(url), /\/api\/chat$/)
    digestCalls += 1
    const body = JSON.parse(init.body)
    if (digestCalls === 1) return nativeToolReply('todo_write', digestPlan(['in_progress', 'pending']), 'd-plan')
    if (digestCalls >= 2 && digestCalls <= 5) {
      return nativeToolReply('read_file', { path: 'app/tiny.py', offset: 0, limit: 20 }, `d-read-${digestCalls}`)
    }
    if (digestCalls === 6) {
      const prompt = body.messages.map((message) => String(message.content || '')).join('\n')
      assert.match(prompt, /【证据摘要】/, 'repeated visible reads must end with an evidence digest')
      assert.match(prompt, /app\/tiny\.py 第 1/, 'digest lists the ranges already read')
      assert.match(prompt, /禁止再次 read_file \/ code_search/, 'digest forbids repeating the same reads')
      return nativeToolReply('search_replace', {
        path: 'app/tiny.py',
        old_string: 'STATUS = "pending"',
        new_string: 'STATUS = "completed"',
      }, 'd-fix')
    }
    if (digestCalls === 7) return nativeToolReply('todo_write', digestPlan(['completed', 'in_progress']), 'd-advance')
    if (digestCalls === 8) {
      const prompt = body.messages.map((message) => String(message.content || '')).join('\n')
      assert.match(prompt, /【证据摘要】/, 'digest stays in context while the todo advances')
      return nativeToolReply('run_tests', {}, 'd-verify')
    }
    if (digestCalls === 9) return nativeToolReply('todo_write', digestPlan(['completed', 'completed']), 'd-complete')
    return textReply('已修复并验证通过。')
  }
  const digested = await runHostAgentLoop({
    model: 'fixture-auto-continue:latest',
    userLine: '修复 app/tiny.py 并验证',
    allowWrites: true,
    autoApplyWrites: true,
    interactionMode: 'agent',
    requireAppliedWrite: true,
    maxTurns: 20,
    requestId: 'fixture-evidence-digest',
    onDelta: (chunk) => streamed.push(String(chunk)),
  })
  assert.equal(digested.ok, true, `${digested.error}\n${JSON.stringify(digested.toolTrace, null, 2)}`)
  assert.doesNotMatch(digested.error || '', /重复读取后/)
  assert.match(fs.readFileSync(path.join(digestWorkspace, 'app/tiny.py'), 'utf8'), /STATUS = "completed"/)
  console.log('check-host-auto-continue: ok (重复读取可见内容时按证据摘要收口，而不是直接暂停)')

  // ── 写盘后用 sed/grep 原地重读：必须算探索，不能靠它耗尽轮次 ─────────
  // 日志实证：deepseek-v4-flash 写盘后用 `sed -n` / `grep -A` 重读 app/user_manager.py
  // 二十多轮，run_command 从未被当作只读探索，最终撞上 34 轮上限。
  const shellWorkspace = path.join(temp, 'shell-workspace')
  fs.mkdirSync(path.join(shellWorkspace, 'app'), { recursive: true })
  fs.writeFileSync(path.join(shellWorkspace, 'app/shell.py'), 'STATUS = "pending"\n')
  fs.writeFileSync(path.join(shellWorkspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test.cjs' } }))
  fs.writeFileSync(path.join(shellWorkspace, 'test.cjs'), `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    assert.match(fs.readFileSync('app/shell.py', 'utf8'), /STATUS = "completed"/)
  `)
  store.saveWorkspace(shellWorkspace)

  let shellCalls = 0
  let shellPhase = 'explore'
  let shellSedRounds = 0
  const shellPlan = (statuses) => ({
    items: [
      { id: 's1', title: '修复 app/shell.py', status: statuses[0] },
      { id: 's2', title: '统一验证', status: statuses[1] },
    ],
  })
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/show')) {
      return Response.json({ capabilities: ['tools'], model_info: { 'fixture.context_length': 32_768 } })
    }
    if (String(url).endsWith('/api/version')) return Response.json({ version: 'fixture' })
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [] })
    // 索引/检索用的 embedding 请求不占对话轮次。
    if (/\/api\/embed(dings)?$/.test(String(url))) return Response.json({ embedding: [0.1, 0.2] })
    assert.match(String(url), /\/api\/chat$/)
    shellCalls += 1
    const body = JSON.parse(init.body)
    if (shellCalls === 1) return nativeToolReply('todo_write', shellPlan(['in_progress', 'pending']), 's-plan')
    if (shellCalls === 2) {
      return nativeToolReply('search_replace', {
        path: 'app/shell.py',
        old_string: 'STATUS = "pending"',
        new_string: 'STATUS = "completed"',
      }, 's-fix')
    }
    const prompt = body.messages.map((message) => String(message.content || '')).join('\n')
    if (shellPhase === 'explore') {
      // 只读 sed 反复重读同一范围：中途会经历“通用提示 → 修改提示/自动验证 → 证据摘要”，
      // 这里不写死轮次，按提示内容决定何时收口，避免对内部提示顺序过度耦合。
      if (prompt.includes('【证据摘要】')) {
        assert.match(prompt, /已执行的只读命令：.*sed -n/, 'digest lists the repeated read-only commands')
        shellPhase = 'advance'
        return nativeToolReply('todo_write', shellPlan(['completed', 'in_progress']), 's-advance')
      }
      shellSedRounds += 1
      assert.ok(shellSedRounds <= 12, `repeated read-only shell rounds must not exhaust the turn budget (${shellSedRounds})`)
      return nativeToolReply('run_command', { command: "sed -n '1,5p' app/shell.py" }, `s-sed-${shellCalls}`)
    }
    if (shellPhase === 'advance') {
      shellPhase = 'verify'
      return nativeToolReply('run_tests', {}, 's-verify')
    }
    if (shellPhase === 'verify') {
      shellPhase = 'done'
      return nativeToolReply('todo_write', shellPlan(['completed', 'completed']), 's-complete')
    }
    return textReply('已修复并验证通过。')
  }
  const shellRun = await runHostAgentLoop({
    model: 'fixture-auto-continue:latest',
    userLine: '修复 app/shell.py 并验证',
    allowWrites: true,
    autoApplyWrites: true,
    interactionMode: 'agent',
    requireAppliedWrite: true,
    maxTurns: 16,
    requestId: 'fixture-readonly-shell',
    onDelta: (chunk) => streamed.push(String(chunk)),
  })
  assert.equal(shellRun.ok, true, `${shellRun.error}\n${JSON.stringify(shellRun.toolTrace, null, 2)}`)
  assert.doesNotMatch(shellRun.error || '', /工具轮次上限|重复读取后/)
  const shellReads = shellRun.toolTrace.filter(({ tool }) => tool === 'run_command').length
  assert.ok(shellReads >= 3, `expected repeated read-only shell commands (${shellReads})`)
  assert.match(fs.readFileSync(path.join(shellWorkspace, 'app/shell.py'), 'utf8'), /STATUS = "completed"/)
  console.log('check-host-auto-continue: ok (写盘后重复 sed/grep 重读按探索收口，不再耗尽轮次)')

  // ── 重启后接回“已写入且验证通过”的步骤：不能重审/重写 ─────────────
  // 日志实证 gemma4:26b 11:13 续跑：任务 3 的 app/user_manager.py 上一轮已改好、
  // 测试也通过，模型仍重读 20 多轮，38 轮时撞上工具轮次上限。
  // 期望：续作交接说明已落盘/已验证；重读按恢复计但每步限额；停止推进时先给证据摘要。
  const reauditWorkspace = path.join(temp, 'reaudit-workspace')
  fs.mkdirSync(path.join(reauditWorkspace, 'app'), { recursive: true })
  fs.writeFileSync(path.join(reauditWorkspace, 'app/reaudit.py'), 'STATUS = "completed"\n')
  fs.writeFileSync(path.join(reauditWorkspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test.cjs' } }))
  fs.writeFileSync(path.join(reauditWorkspace, 'test.cjs'), `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    assert.match(fs.readFileSync('app/reaudit.py', 'utf8'), /STATUS = "completed"/)
  `)
  store.saveWorkspace(reauditWorkspace)

  const reauditTodos = [
    { id: 'a1', title: '修复 app/reaudit.py', status: 'in_progress' },
    { id: 'a2', title: '统一验证', status: 'pending' },
  ]
  const reauditPlan = (statuses) => ({
    items: reauditTodos.map((item, index) => ({ ...item, status: statuses[index] })),
  })
  let reauditCalls = 0
  let reauditPhase = 'reread'
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url)
    if (target.endsWith('/api/show')) {
      return Response.json({ capabilities: ['tools'], model_info: { 'fixture.context_length': 32_768 } })
    }
    if (target.endsWith('/api/version')) return Response.json({ version: 'fixture' })
    if (target.endsWith('/api/tags')) return Response.json({ models: [] })
    if (/\/api\/embed(dings)?$/.test(target)) return Response.json({ embedding: [0.1, 0.2] })
    assert.match(target, /\/api\/chat$/)
    reauditCalls += 1
    const body = JSON.parse(init.body)
    const prompt = body.messages.map((message) => String(message.content || '')).join('\n')
    if (reauditPhase === 'reread') {
      if (prompt.includes('【证据摘要】')) {
        assert.match(prompt, /已写入（已保留在工作区）：.*app\/reaudit\.py/)
        assert.match(prompt, /最近验证：run_tests 通过/)
        assert.match(prompt, /标为 completed/)
        assert.doesNotMatch(prompt, /待办未推进，按已有证据执行修改/, 'a step that is already applied must not be told to modify again')
        reauditPhase = 'advance'
        return nativeToolReply('todo_write', reauditPlan(['completed', 'in_progress']), 'a-advance')
      }
      assert.ok(reauditCalls <= 8, `re-reading an applied step must be cut off by the digest, not run to the turn limit (${reauditCalls})`)
      if (reauditCalls === 1) {
        assert.match(prompt, /【续作状态】/)
        assert.match(prompt, /已完成项不要重做/)
        assert.match(prompt, /上次已写入并保留在工作区：.*app\/reaudit\.py/)
        assert.match(prompt, /上次运行最近验证：run_tests 通过/)
      }
      return nativeToolReply('read_file', { path: 'app/reaudit.py' }, `a-read-${reauditCalls}`)
    }
    if (reauditPhase === 'advance') {
      reauditPhase = 'verify'
      return nativeToolReply('run_tests', {}, 'a-verify')
    }
    if (reauditPhase === 'verify') {
      reauditPhase = 'done'
      return nativeToolReply('todo_write', reauditPlan(['completed', 'completed']), 'a-complete')
    }
    return textReply('已确认改动并验证通过。')
  }
  const reaudit = await runHostAgentLoop({
    model: 'fixture-auto-continue:latest',
    userLine: '继续此任务',
    allowWrites: true,
    autoApplyWrites: true,
    interactionMode: 'agent',
    requireAppliedWrite: true,
    resumePendingAgentWork: true,
    maxTurns: 16,
    requestId: 'fixture-resume-applied-step',
    resumeState: {
      todos: reauditTodos,
      verification: { status: 'passed', tool: 'run_tests', exitCode: 0 },
      taskProgress: {
        version: 1,
        idleLimit: 2,
        idle: { todoId: 'a1', streak: 0 },
        evidence: { a1: ['write:3', 'verify:passed:run_tests:0:'] },
        completed: {},
        writeRevision: 3,
        confirmedAppliedPaths: ['app/reaudit.py'],
        lastProgressAt: 0,
      },
    },
    onDelta: (chunk) => streamed.push(String(chunk)),
  })
  assert.equal(reaudit.ok, true, `${reaudit.error}\n${JSON.stringify(reaudit.toolTrace, null, 2)}`)
  assert.match(streamed.join(''), /按已读证据收口/)
  assert.equal(
    reaudit.toolTrace.filter(({ tool }) => ['search_replace', 'write_file', 'multi_edit', 'apply_patch'].includes(tool)).length,
    0,
    'an already-applied step must not be rewritten on resume',
  )
  assert.equal(reaudit.todos.every(({ status }) => status === 'completed'), true)
  console.log('check-host-auto-continue: ok (续跑接回已写入步骤时给证据摘要收口，不重审不重写)')

  // ── 轮次在收尾时耗尽，但写入+验证+待办都已完成：不能报「执行未完成」 ──
  // 日志实证：ComfyUI 任务 7 个文件已写入、799 tests passed、待办全部完成，
  // 只因模型最后一轮还在调用工具撞到轮次上限，就同时渲染完整总结与红色失败卡。
  const closeoutWorkspace = path.join(temp, 'closeout-workspace')
  fs.mkdirSync(path.join(closeoutWorkspace, 'app'), { recursive: true })
  fs.writeFileSync(path.join(closeoutWorkspace, 'app/closeout.py'), 'STATUS = "pending"\n')
  fs.writeFileSync(path.join(closeoutWorkspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test.cjs' } }))
  fs.writeFileSync(path.join(closeoutWorkspace, 'test.cjs'), `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    assert.match(fs.readFileSync('app/closeout.py', 'utf8'), /STATUS = "completed"/)
  `)
  store.saveWorkspace(closeoutWorkspace)

  const closeoutPlan = (statuses) => ({
    items: [
      { id: 'c1', title: '修复 app/closeout.py', status: statuses[0] },
      { id: 'c2', title: '统一验证', status: statuses[1] },
    ],
  })
  // 同一轮既给收尾正文又继续调用工具：本地模型常见，正是耗尽轮次的形态。
  const textWithToolReply = (content, name, args, id) => new Response(JSON.stringify({
    message: {
      role: 'assistant',
      content,
      tool_calls: [{ id, type: 'function', function: { name, arguments: args } }],
    },
    done: true,
  }), { status: 200, headers: { 'content-type': 'application/json' } })

  let closeoutCalls = 0
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url)
    if (target.endsWith('/api/show')) {
      return Response.json({ capabilities: ['tools'], model_info: { 'fixture.context_length': 32_768 } })
    }
    if (target.endsWith('/api/version')) return Response.json({ version: 'fixture' })
    if (target.endsWith('/api/tags')) return Response.json({ models: [] })
    if (/\/api\/embed(dings)?$/.test(target)) return Response.json({ embedding: [0.1, 0.2] })
    assert.match(target, /\/api\/chat$/)
    closeoutCalls += 1
    if (closeoutCalls === 1) return nativeToolReply('todo_write', closeoutPlan(['in_progress', 'pending']), 'c-plan')
    if (closeoutCalls === 2) {
      return nativeToolReply('search_replace', {
        path: 'app/closeout.py',
        old_string: 'STATUS = "pending"',
        new_string: 'STATUS = "completed"',
      }, 'c-fix')
    }
    if (closeoutCalls === 3) return nativeToolReply('run_tests', {}, 'c-verify')
    if (closeoutCalls === 4) return nativeToolReply('todo_write', closeoutPlan(['completed', 'completed']), 'c-complete')
    // 已经无事可做，模型仍反复读文件直至轮次上限。
    return textWithToolReply('优化已完成并验证通过。', 'read_file', { path: 'app/closeout.py' }, `c-read-${closeoutCalls}`)
  }
  const closeout = await runHostAgentLoop({
    model: 'fixture-auto-continue:latest',
    userLine: '优化 app/closeout.py 并验证',
    allowWrites: true,
    autoApplyWrites: true,
    interactionMode: 'agent',
    requireAppliedWrite: true,
    maxTurns: 6,
    requestId: 'fixture-closeout-at-turn-limit',
    onDelta: (chunk) => streamed.push(String(chunk)),
  })
  assert.equal(closeout.ok, true, `${closeout.error}\n${JSON.stringify(closeout.toolTrace, null, 2)}`)
  assert.equal(closeout.verified, true, 'verification already passed; do not report a failed turn')
  assert.equal(closeout.todos.every(({ status }) => status === 'completed'), true)
  assert.equal(closeout.truncated, undefined, 'a completed objective is not a partial result')
  assert.match(closeout.content, /优化已完成/)
  assert.match(fs.readFileSync(path.join(closeoutWorkspace, 'app/closeout.py'), 'utf8'), /STATUS = "completed"/)
  console.log('check-host-auto-continue: ok (轮次耗尽但目标已完成时按成功收口，不标成失败)')

  // ── 验证已通过但待办停在 in_progress：先给收尾回合，不能直接报轮次上限 ──
  // 日志实证：ComfyUI 任务 799 tests passed、2 文件已写入，随后模型继续只读探索，
  // 直到轮次上限时「运行测试并核对诊断」仍未标 completed，被误报为执行失败。
  const verifyCloseWorkspace = path.join(temp, 'verify-closeout-workspace')
  fs.mkdirSync(path.join(verifyCloseWorkspace, 'app'), { recursive: true })
  fs.writeFileSync(path.join(verifyCloseWorkspace, 'app/verify.py'), 'STATUS = "pending"\n')
  for (let i = 1; i <= 6; i += 1) {
    fs.writeFileSync(path.join(verifyCloseWorkspace, `app/probe${i}.py`), `PROBE = ${i}\n`)
  }
  fs.writeFileSync(path.join(verifyCloseWorkspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test.cjs' } }))
  fs.writeFileSync(path.join(verifyCloseWorkspace, 'test.cjs'), `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    assert.match(fs.readFileSync('app/verify.py', 'utf8'), /STATUS = "completed"/)
  `)
  store.saveWorkspace(verifyCloseWorkspace)

  const verifyClosePlan = (statuses) => ({
    items: [
      { id: 'v1', title: '修复 app/verify.py', status: statuses[0] },
      { id: 'v2', title: '运行测试并核对改动文件诊断', status: statuses[1] },
    ],
  })
  let verifyCloseCalls = 0
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url)
    if (target.endsWith('/api/show')) {
      return Response.json({ capabilities: ['tools'], model_info: { 'fixture.context_length': 32_768 } })
    }
    if (target.endsWith('/api/version')) return Response.json({ version: 'fixture' })
    if (target.endsWith('/api/tags')) return Response.json({ models: [] })
    assert.match(target, /\/api\/chat$/)
    verifyCloseCalls += 1
    if (verifyCloseCalls === 1) return nativeToolReply('todo_write', verifyClosePlan(['in_progress', 'pending']), 'v-plan')
    if (verifyCloseCalls === 2) {
      return nativeToolReply('search_replace', {
        path: 'app/verify.py',
        old_string: 'STATUS = "pending"',
        new_string: 'STATUS = "completed"',
      }, 'v-fix')
    }
    if (verifyCloseCalls === 3) return nativeToolReply('run_tests', {}, 'v-test')
    if (verifyCloseCalls === 4) return nativeToolReply('todo_write', verifyClosePlan(['completed', 'in_progress']), 'v-advance')
    // 验证已过后仍继续只读探索：先消耗检查点续轮，再撞到第二次预算上限。
    if (verifyCloseCalls >= 5 && verifyCloseCalls <= 10) {
      const index = verifyCloseCalls - 4
      return nativeToolReply('read_file', { path: `app/probe${index}.py` }, `v-read-${index}`)
    }
    if (verifyCloseCalls === 11) return nativeToolReply('todo_write', verifyClosePlan(['completed', 'completed']), 'v-complete')
    return textReply('改动已完成，测试通过，待办已收尾。')
  }
  const verifyClose = await runHostAgentLoop({
    model: 'fixture-auto-continue:latest',
    userLine: '修复 app/verify.py 并运行测试',
    allowWrites: true,
    autoApplyWrites: true,
    interactionMode: 'agent',
    requireAppliedWrite: true,
    maxTurns: 6,
    requestId: 'fixture-verify-closeout',
    onDelta: (chunk) => streamed.push(String(chunk)),
  })
  assert.equal(verifyClose.ok, true, `${verifyClose.error}\n${JSON.stringify(verifyClose.toolTrace, null, 2)}`)
  assert.match(streamed.join(''), /验证已通过，正在收尾/)
  assert.equal(verifyClose.verified, true)
  assert.equal(verifyClose.todos.every(({ status }) => status === 'completed'), true)
  assert.match(verifyClose.content, /待办已收尾/)
  console.log('check-host-auto-continue: ok (验证已通过但待办未收尾时给收尾回合，不直接报轮次上限)')

} finally {
  globalThis.fetch = originalFetch
  fs.rmSync(temp, { recursive: true, force: true })
}
