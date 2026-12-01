#!/usr/bin/env node
/**
 * 闸门：禁止「只口述接下来用 code_search」却零 tool_calls 成功收尾。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'host-deferred-tool-plan-'))
const workspace = path.join(temp, 'workspace')
const userData = path.join(temp, 'user-data')
process.env.CLAUDE_ORCHESTRATOR_PROJECT_ROOT = process.cwd()
process.env.CLAUDE_ORCHESTRATOR_USER_DATA = userData
process.env.WORKBENCH_WORKSPACE = workspace

const { PROJECT_DB_PATH } = await import('../server/paths.mjs')
assert.equal(PROJECT_DB_PATH, path.join(userData, '.claudecode', 'workbench.db'))
const {
  looksLikeDeferredToolPlan,
  runHostAgentLoop,
} = await import('../server/host-agent-loop.mjs')

assert.equal(
  looksLikeDeferredToolPlan(
    '为了回答您的问题，我需要先了解项目。接下来，我将使用 `code_search` 来定位关键文件。',
  ),
  true,
  'Chinese deferred code_search plan',
)
assert.equal(
  looksLikeDeferredToolPlan('Next I will use read_file to inspect package.json.'),
  true,
  'English deferred read_file plan',
)
assert.equal(
  looksLikeDeferredToolPlan('项目是桌面 Agent 工作台，入口在 desktop/main.mjs，可优化启动与索引。'),
  false,
  'substantive answer without deferred tool promise',
)
assert.equal(
  looksLikeDeferredToolPlan('已用 code_search 找到入口，主功能是编排本地/云端 Agent。'),
  false,
  'past-tense tool mention is not a deferred plan',
)

fs.mkdirSync(path.join(workspace, 'server'), { recursive: true })
fs.writeFileSync(
  path.join(workspace, 'server', 'index.mjs'),
  'export const purpose = "desktop agent workbench"\n',
  'utf8',
)
fs.writeFileSync(
  path.join(workspace, 'package.json'),
  JSON.stringify({ name: 'fixture-deferred', scripts: { test: 'node -e "process.exit(0)"' } }),
)
const store = await import('../server/store.mjs')
store.saveWorkspace(workspace)
store.saveChatSettings({
  model: 'fixture-deferred-plan:latest',
  localOllamaModel: 'fixture-deferred-plan:latest',
  localModelCatalog: ['fixture-deferred-plan:latest'],
  chatEnabledLocalModels: ['fixture-deferred-plan:latest'],
  orchestrationMode: 'local-mcp',
  ollamaBase: 'http://ollama-fixture:11434',
})

const originalFetch = globalThis.fetch
let chatCall = 0
const nudges = []

const nativeToolReply = (name, args, id) =>
  new Response(
    JSON.stringify({
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{ id, type: 'function', function: { name, arguments: args } }],
      },
      done: true,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )

const textReply = (content) =>
  new Response(
    JSON.stringify({
      message: { role: 'assistant', content },
      done: true,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )

try {
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/show')) {
      return new Response(
        JSON.stringify({
          capabilities: ['tools'],
          model_info: { 'fixture.context_length': 32_768 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (!String(url).endsWith('/api/chat')) throw new Error(`Unexpected URL: ${url}`)
    chatCall += 1
    const body = JSON.parse(init.body || '{}')
    const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user')
    const lastUserText = String(lastUser?.content || '')
    if (/禁止只描述计划|必须调用工具|原生 tool_calls/.test(lastUserText)) {
      nudges.push(lastUserText)
    }
    if (chatCall === 1) {
      return nativeToolReply(
        'get_diagnostics',
        { paths: ['server/index.mjs'] },
        'diag-1',
      )
    }
    if (chatCall === 2) {
      return textReply(
        '为了回答您的问题，我需要先了解项目的主要功能和结构。接下来，我将使用 `code_search` 来定位关键文件和代码片段。',
      )
    }
    if (chatCall === 3) {
      assert.ok(nudges.length >= 1, 'host must nudge after deferred tool plan')
      assert.equal(Boolean(body.tools?.length), true, 'nudge round keeps tools schema')
      return nativeToolReply('code_search', { query: 'purpose workbench' }, 'search-1')
    }
    if (chatCall === 4) {
      return nativeToolReply('read_file', { path: 'server/index.mjs' }, 'read-1')
    }
    return textReply('本项目是桌面 Agent 工作台；入口在 server/index.mjs。可优化索引与启动路径。')
  }

  const result = await runHostAgentLoop({
    model: 'fixture-deferred-plan:latest',
    userLine: '告诉我这个项目主要是做什么的？可以进行哪些优化',
    allowWrites: false,
    readOnlyTurn: true,
    requireAppliedWrite: false,
    interactionMode: 'agent',
    turnIntent: 'readonly',
    onDelta: () => {},
  })

  assert.equal(result.ok, true, `expected success after real tools, got ${result.error || ''}`)
  assert.ok(chatCall >= 4, `expected explore rounds after nudge, got chatCall=${chatCall}`)
  assert.ok(
    (result.toolTrace || []).some((t) => t.tool === 'code_search' || t.tool === 'read_file'),
    'must actually explore before answering',
  )
  assert.ok(
    !looksLikeDeferredToolPlan(result.content),
    'final content must not be a deferred plan',
  )
} finally {
  globalThis.fetch = originalFetch
  fs.rmSync(temp, { recursive: true, force: true })
}

console.log('check-host-deferred-tool-plan: ok')
