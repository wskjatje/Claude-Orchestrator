import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { setTimeout as wait } from 'node:timers/promises'

const require = createRequire(import.meta.url)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'extension-closure-'))
const workspace = path.join(temp, 'workspace')
fs.mkdirSync(workspace)
process.env.CLAUDE_ORCHESTRATOR_USER_DATA = temp
const model = 'extension-fixture:latest'
const base = 'http://ollama-extension-fixture:11434'
const originalFetch = globalThis.fetch
const calls = []
let failStep = true
let offline = false
let branches = 0
let maxBranches = 0
let failParallelBranch = true
const durableBranches = []
const acceptanceChecks = []

const store = await import('../server/store.mjs')
const { orchestrationChainPath } = await import('../server/paths.mjs')
const { updateWorkspaceGraphAst } = await import('../server/ensure-graphify.mjs')
const { buildCodeIndex, codeIndexRuntimeStatus, searchCodeIndex } = await import('../server/code-index.mjs')
const { connectHostMcpRuntime, resolveHostMcpScope } = await import('../server/host-mcp-runtime.mjs')
const { startDurableHostAgentRun } = await import('../server/host-agent-run-manager.mjs')
const { loadMcpToolResults, loadMcpHealthSnapshot, saveMcpHealthSnapshot } = await import('../server/mcp-health-persist.mjs')
const cad = require('../server/cad-bridge.cjs')
const support = require('../server/cad-support.cjs')
const originalAgents = support.collectAgentMarkdownEntries
support.collectAgentMarkdownEntries = () => ['qa-a', 'qa-b'].map((stem) => ({ stem, enabled: true }))

const { agentResultMarkdown } = require('../server/agent-result-presentation.cjs')
store.saveWorkspace(workspace)
store.saveChatSettings({ model, localOllamaModel: model, orchestrationMode: 'local-mcp', ollamaBase: base,
  localModelCatalog: [model], chatEnabledLocalModels: [model] })
fs.writeFileSync(path.join(workspace, 'animals.js'), 'export const cabybara = 1\n')
fs.writeFileSync(path.join(workspace, 'keyboard.js'), 'export const keyboard = 1\n')

globalThis.fetch = async (url, init) => {
  const address = new URL(url)
  assert.equal(address.origin, base, `unexpected live request: ${address.origin}`)
  if (address.pathname === '/api/tags') return Response.json({ models: [{ name: model, digest: 'fixture' }] })
  if (address.pathname === '/api/version') return Response.json({ version: '0.18.0' })
  if (address.pathname === '/api/show') return Response.json({ capabilities: ['completion', 'tools'], model_info: {} })
  if (address.pathname === '/api/embeddings') {
    if (offline) return new Response(null, { status: 503 })
    const { prompt } = JSON.parse(init.body)
    return Response.json({ embedding: prompt.startsWith('keyboard.js') ? [0, 1] : [1, 0] })
  }
  assert.equal(address.pathname, '/api/chat')
  const { messages, tools } = JSON.parse(init.body)
  const lastUser = messages.findLast(message => message.role === 'user')
  if (lastUser?.content.includes('CASE_NATIVE_TOOL_TRACE')) {
    const mcp = lastUser.content.includes('MCP filesystem')
    const tool = mcp ? 'mcp__filesystem__list_directory' : 'read_file'
    assert.ok(tools.some(item => item.function.name === tool))
    assert.ok(!tools.some(item => item.function.name === 'write_file'))
    if (!messages.some(message => message.role === 'tool')) {
      return Response.json({ message: { role: 'assistant', tool_calls: [{ id: 'native-tool', type: 'function',
        function: { name: tool, arguments: { path: mcp ? workspace : 'animals.js' } } }] }, done: true })
    }
    const content = String.raw`\### 核对结果` + '\n' + String.raw`\*\*已取得工作区证据\*\*`
    return Response.json({ message: { role: 'assistant', content }, done: true })
  }
  const acceptance = messages.findLast(message => message.content?.includes('只验收原步骤。'))
  if (acceptance) {
    acceptanceChecks.push('B')
    const { tools } = JSON.parse(init.body)
    assert.ok(!tools.some(tool => ['write_file', 'run_command'].includes(tool.function.name)))
    return Response.json({ message: { role: 'assistant',
      content: 'CHAIN_STEP_RESULT: {"status":"passed","evidence":"已核对原步骤的文件证据"}' }, done: true })
  }
  const chainStep = messages.findLast(message => message.content?.includes('【任务链步骤】'))
  if (chainStep) {
    const step = chainStep.content.includes('CASE_READ_ALPHA') ? 'A' : 'B'
    if (!messages.some(message => message.role === 'tool')) {
      calls.push(step)
      return Response.json({ message: { role: 'assistant', content: '', tool_calls: [{ id: `read-${step}`,
        type: 'function', function: { name: 'read_file', arguments: { path: 'animals.js' } } }] }, done: true })
    }
    const content = step === 'B' && failStep ? '这一步尚未完成。'
      : `已读取工作区。\nCHAIN_STEP_RESULT: {"status":"passed","evidence":"已读取 ${step}"}`
    return Response.json({ message: { role: 'assistant', content }, done: true })
  }
  if (messages.some(message => message.content?.includes('并行执行汇总'))) {
    return new Response('{"error":"QA_SUMMARY_REJECTED"}', { status: 400 })
  }
  const branchMessage = messages.findLast(message => message.role === 'user')
  if (branchMessage?.content.includes('CASE_DURABLE_FANOUT')) {
    const branch = branchMessage.content.includes('qa-a') ? 'A' : 'B'
    durableBranches.push(branch)
    if (branch === 'B' && failParallelBranch) {
      return new Response('{"error":"QA_BRANCH_REJECTED"}', { status: 400 })
    }
  }
  branches++
  maxBranches = Math.max(maxBranches, branches)
  await wait(35)
  branches--
  return Response.json({ message: { role: 'assistant', content: '分支已完成只读检查。' }, done: true })
}

let sessions = { activeId: 'fixture', sessions: [{ id: 'fixture', modelId: model, history: [] }] }
cad.init({ loadWorkspace: store.loadWorkspace, loadChatSettings: store.loadChatSettings,
  loadChatSessions: () => sessions, saveChatSessions: next => { sessions = next }, orchestrationChainPath })
const routes = cad.createHandlers()
const rpc = (route, body) => routes[route](body ? [body] : [])

async function runChain(resume = false) {
  const outcome = await rpc('orchestration:startChainRun', {
    pinnedSessionId: 'fixture',
    ...(resume ? { resumeOnly: true } : { autoPlan: true }),
  })
  assert.equal(outcome.started, true, outcome.error)
  for (let i = 0; i < 200; i++) {
    if (!(await rpc('orchestration:getChainRunStatus')).running) return
    await wait(15)
  }
  assert.fail('任务链在隔离夹具中未结束')
}

// 旧版运行轨迹默认写到 HOME；夹具只重定向这一条历史路径。
const memoryFile = path.join(os.homedir(), '.claude', 'memory', 'events.jsonl')
const append = fs.appendFileSync
const mkdir = fs.mkdirSync
fs.appendFileSync = (file, ...args) => append(file === memoryFile ? path.join(temp, 'events.jsonl') : file, ...args)
fs.mkdirSync = (dir, ...args) => mkdir(dir === path.dirname(memoryFile) ? temp : dir, ...args)

try {
  const missingModel = await rpc('multi-agent:executeParallel', { agents: ['qa-a', 'qa-b'], task: '报告结果', modelId: 'missing' })
  assert.equal(missingModel.status, 'failed')
  assert.match(missingModel.error, /模型/)
  const parallel = await rpc('multi-agent:executeParallel', { agents: ['qa-a', 'qa-b'], task: '只读检查', modelId: model })
  assert.deepEqual(parallel.outputs.map(output => [output.agentName, output.ok]), [['qa-a', true], ['qa-b', true]])
  assert.equal(maxBranches, 2)
  assert.equal(parallel.status, 'partial')
  assert.equal(parallel.synthesis?.ok, false)
  const parallelEvidence = await rpc('multi-agent:executeParallel', {
    agents: ['qa-a', 'qa-b'], task: '只读检查 CASE_NATIVE_TOOL_TRACE', modelId: model, needSynthesis: false,
  })
  assert.deepEqual(parallelEvidence.outputs.map(output => output.agentTurn.streamEvents.map(event => event.tool)),
    [['read_file'], ['read_file']])
  assert.ok(parallelEvidence.outputs.every(output => output.agentTurn.structuredResult && output.output.includes('### 核对结果')))

  const delegated = await rpc('multi-agent:executeDelegation', { orchestratorModel: model, delegation: {
    steps: [{ agentName: 'qa-a', instruction: '只读检查 CASE_NATIVE_TOOL_TRACE' }], synthesize: false,
  } })
  assert.equal(delegated.ok, true)
  assert.equal(delegated.stepResults[0].agentTurn.streamEvents[0].status, 'ok')
  assert.equal(delegated.stepResults[0].output, '### 核对结果\n**已取得工作区证据**')
  assert.equal(agentResultMarkdown('⋯ Bash · pytest\n请看 `\\**`\n```text\n⋯ Bash\n```'),
    '请看 `\\**`\n```text\n⋯ Bash\n```')
  assert.equal(agentResultMarkdown(String.raw`查看 \`animals.js\``), '查看 `animals.js`')

  const durable = { agents: ['qa-a', 'qa-b'], task: '检查 CASE_DURABLE_FANOUT',
    modelId: model, runId: 'fixture-fanout', sessionId: 'fixture', needSynthesis: false }
  assert.equal((await rpc('multi-agent:executeParallel', durable)).status, 'partial')
  failParallelBranch = false
  assert.equal((await rpc('multi-agent:executeParallel', { ...durable, resume: true })).status, 'succeeded')
  assert.deepEqual(durableBranches, ['A', 'B', 'B'])
  assert.equal((await rpc('multi-agent:executeParallel', { ...durable, resume: true })).status, 'succeeded')
  assert.equal(durableBranches.length, 3, '已完成并行执行再次继续时不会调用模型')

  const template = { templateId: 'test-closure', name: '链夹具', steps: [
    { agentName: 'qa-b', taskId: 'B', instruction: '只读检查 CASE_READ_BETA', depends_on: ['A'] },
    { agentName: 'qa-a', taskId: 'A', instruction: '只读检查 CASE_READ_ALPHA' },
  ] }
  const id = `official-${template.templateId}`
  await rpc('orchestration:ensureOfficialChains', { items: [template] })
  await rpc('orchestration:activateChain', { id })
  await runChain()
  const getState = async () => (await rpc('orchestration:getChain', { id })).chain.state
  assert.deepEqual(calls, ['A', 'B'], JSON.stringify(await getState(), null, 2))
  assert.equal((await getState()).status, 'partial_success')
  await rpc('orchestration:ensureOfficialChains', { items: [template] })
  assert.equal((await getState()).currentIndex, 1)
  assert.deepEqual((await getState()).plan.map(step => step.execution?.status), ['failed', 'passed'])
  const originalStepRun = (await getState()).plan.find(step => step.taskId === 'B')?.runRequestId
  assert.ok(originalStepRun)
  failStep = false
  await runChain(true)
  assert.deepEqual(calls, ['A', 'B'])
  assert.deepEqual(acceptanceChecks, ['B'])
  assert.equal((await getState()).plan.find(step => step.taskId === 'B')?.runRequestId, originalStepRun)
  assert.equal((await getState()).status, 'completed')
  const finishedChain = await rpc('orchestration:startChainRun', { pinnedSessionId: 'fixture', resumeOnly: true })
  assert.equal(finishedChain.completed, true)
  assert.equal(finishedChain.started, false)
  assert.deepEqual(calls, ['A', 'B'])
  const chainMessages = sessions.sessions[0].history.filter(message => message.chainRun && message.agentTurn)
  assert.ok(chainMessages.some(message => message.agentTurn.streamEvents.some(event => event.tool === 'read_file')))
  assert.ok(chainMessages.some(message => message.agentTurn.status === 'incomplete'))

  const built = await buildCodeIndex({ embed: true })
  assert.equal(built.vectorCount, 2)
  const semantic = await searchCodeIndex({ query: 'aquatic rodent' })
  assert.equal(semantic.searchMode, 'hybrid')
  assert.equal(semantic.hits[0]?.relPath, 'animals.js')
  offline = true
  const keyword = await searchCodeIndex({ query: 'keyboard' })
  assert.equal(keyword.hybrid, false)
  assert.equal(keyword.embeddingUnavailable, true)
  assert.equal(keyword.hits[0]?.relPath, 'keyboard.js')
  assert.equal((await codeIndexRuntimeStatus()).searchMode, 'keyword')

  const filesystemBin = path.resolve('tools/mcp-npx/node_modules/.bin/mcp-server-filesystem')
  assert.ok(fs.existsSync(filesystemBin), '需要项目自带的 Filesystem MCP')
  const config = path.join(temp, 'mcp.json')
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { filesystem: { command: filesystemBin, args: [workspace] } } }))
  saveMcpHealthSnapshot(config, [{ name: 'filesystem', status: 'ok' }])
  const ordinaryScope = resolveHostMcpScope({ userLine: '修改 animals.js', configPath: config })
  assert.deepEqual(ordinaryScope.servers, [])
  const explicitScope = resolveHostMcpScope({ userLine: '请调用 MCP filesystem 工具', configPath: config })
  assert.deepEqual(explicitScope.required, ['filesystem'])
  const limitedScope = resolveHostMcpScope({
    requestedServers: ['other'], userLine: '请调用 MCP filesystem 工具', configPath: config,
  })
  assert.deepEqual(limitedScope.servers, ['other'])
  assert.deepEqual(limitedScope.outsideScope, ['filesystem'])

  const runtime = await connectHostMcpRuntime({ workspaceRoot: workspace, mcpConfigAbsolutePath: config,
    allowedMcpServerIds: ['filesystem'] })
  try {
    const callName = 'mcp__filesystem__list_directory'
    assert.deepEqual(loadMcpToolResults(config), {})
    assert.equal((await runtime.call(callName, {})).ok, false)
    assert.deepEqual(loadMcpToolResults(config), {})
    assert.equal((await runtime.call(callName, { path: workspace })).ok, true)
    assert.equal(loadMcpToolResults(config).filesystem?.status, 'ok')
    assert.equal((await runtime.call(callName, { path: path.join(workspace, 'missing') })).ok, false)
    assert.equal(loadMcpToolResults(config).filesystem?.status, 'error')
    assert.equal(loadMcpHealthSnapshot(config).servers.filesystem.status, 'ok')
    const client = runtime.routes.get(callName).client
    client.callTool = async () => { throw new Error('fixture lost MCP connection after dispatch') }
    const dispatched = []
    const unconfirmed = await runtime.call(callName, { path: workspace }, undefined, (record) => dispatched.push(record))
    assert.equal(unconfirmed.outcomeUnknown, true)
    assert.deepEqual(dispatched, [{ tool: callName, server: 'filesystem' }])
    const unknownRun = {
      workspaceRoot: workspace, requestId: 'fixture-mcp-unconfirmed', sessionId: 'fixture',
      userLine: '检查 MCP 状态', model, allowWrites: false, autoApplyWrites: false,
    }
    await startDurableHostAgentRun(unknownRun, {}, { runner: async ({ onProgress }) => {
      onProgress({ pendingMcpInvocation: dispatched[0] })
      return { ok: false, errorType: 'mcp-outcome-unknown', error: '调用结果待确认' }
    } })
    const resumedMcp = await startDurableHostAgentRun({ ...unknownRun, resumePendingAgentWork: true })
    assert.equal(resumedMcp.errorType, 'mcp-outcome-unknown')
    assert.equal(resumedMcp.execution.pendingMcpInvocation.tool, callName)
  } finally {
    await runtime.close()
  }
  store.saveChatSettings({ ...store.loadChatSettings(), mcpConfigAbsolutePath: config })
  const mcpResult = await rpc('local-orchestration:prompt', {
    orchestratorModel: model, userLine: '请调用 MCP filesystem 工具 CASE_NATIVE_TOOL_TRACE',
    interactionMode: 'ask', allowWrites: false, readOnlyTurn: true,
  })
  assert.equal(mcpResult.ok, true, mcpResult.error)
  const mcpEvent = mcpResult.agentTurn.streamEvents.find(event => event.tool === 'mcp__filesystem__list_directory')
  assert.equal(mcpEvent?.status, 'ok')
  assert.match(mcpEvent?.output || '', /animals\.js/)
  assert.equal(mcpResult.content, '### 核对结果\n**已取得工作区证据**')
  console.log('check-extension-closure: ok (任务链断点、并行、检索、MCP)')
} finally {
  support.collectAgentMarkdownEntries = originalAgents
  // 任务链结束后会排队更新图谱，等后台写盘结束再移除测试工作区。
  await updateWorkspaceGraphAst(workspace)
  globalThis.fetch = originalFetch
  fs.appendFileSync = append
  fs.mkdirSync = mkdir
  fs.rmSync(temp, { recursive: true, force: true })
}
