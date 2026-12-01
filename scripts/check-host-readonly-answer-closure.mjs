#!/usr/bin/env node
/**
 * 闸门：只读问答探索够了必须收口作答，禁止撞 tool-turn-limit 无答案。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'host-readonly-answer-'))
const workspace = path.join(temp, 'workspace')
const userData = path.join(temp, 'user-data')
process.env.CLAUDE_ORCHESTRATOR_PROJECT_ROOT = process.cwd()
process.env.CLAUDE_ORCHESTRATOR_USER_DATA = userData
process.env.WORKBENCH_WORKSPACE = workspace

const { PROJECT_DB_PATH } = await import('../server/paths.mjs')
assert.equal(PROJECT_DB_PATH, path.join(userData, '.claudecode', 'workbench.db'))
const {
  hasEnoughReadonlyExploreEvidence,
  runHostAgentLoop,
} = await import('../server/host-agent-loop.mjs')

assert.equal(
  hasEnoughReadonlyExploreEvidence([
    { tool: 'code_search', ok: true },
    { tool: 'read_file', path: 'README.md', ok: true },
  ]),
  true,
  'search + read is enough',
)
assert.equal(
  hasEnoughReadonlyExploreEvidence([
    { tool: 'get_diagnostics', ok: true, detail: 'lint' },
  ]),
  false,
  'diagnostics alone is not enough',
)

fs.mkdirSync(path.join(workspace, 'server'), { recursive: true })
fs.writeFileSync(path.join(workspace, 'README.md'), '# Fixture Workbench\nDesktop agent orchestrator.\n', 'utf8')
fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'fixture-readonly', scripts: { test: 'node -e "process.exit(0)"' } }))
fs.writeFileSync(path.join(workspace, 'server', 'index.mjs'), 'export const purpose = "host agent loop"\n', 'utf8')
const store = await import('../server/store.mjs')
store.saveWorkspace(workspace)
store.saveChatSettings({
  model: 'fixture-readonly-answer:latest',
  localOllamaModel: 'fixture-readonly-answer:latest',
  localModelCatalog: ['fixture-readonly-answer:latest'],
  chatEnabledLocalModels: ['fixture-readonly-answer:latest'],
  orchestrationMode: 'local-mcp',
  ollamaBase: 'http://ollama-fixture:11434',
})

const originalFetch = globalThis.fetch
let chatCall = 0
let sawPlainAnswer = false
const streamed = []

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
    // 收口轮（禁用 tools）必须优先返回自然语言，模拟模型服从 disableTools。
    if (!body.tools?.length) {
      sawPlainAnswer = true
      return textReply('这是桌面 Agent 工作台：入口 server/index.mjs，可优化索引与启动。')
    }
    if (chatCall === 1) return nativeToolReply('list_dir', { path: '.' }, 'list-1')
    if (chatCall === 2) return nativeToolReply('read_file', { path: 'README.md' }, 'read-readme')
    if (chatCall === 3) return nativeToolReply('read_file', { path: 'package.json' }, 'read-pkg')
    if (chatCall === 4) return nativeToolReply('code_search', { query: 'purpose workbench' }, 'search-1')
    if (chatCall === 5) return nativeToolReply('read_file', { path: 'server/index.mjs' }, 'read-server')
    // 故意继续空转探索；宿主应强制 disableTools 收口
    return nativeToolReply('read_file', { path: 'package.json' }, `read-pkg-${chatCall}`)
  }

  const result = await runHostAgentLoop({
    model: 'fixture-readonly-answer:latest',
    userLine: '告诉我这个项目主要是做什么的？可以进行哪些优化',
    allowWrites: false,
    readOnlyTurn: true,
    requireAppliedWrite: false,
    interactionMode: 'agent',
    turnIntent: 'readonly',
    maxTurns: 8,
    onDelta: (chunk) => streamed.push(String(chunk || '')),
  })

  assert.equal(result.ok, true, `expected ok answer, got ${result.error || ''}`)
  assert.notEqual(result.errorType, 'tool-turn-limit', 'must not die on tool-turn-limit')
  assert.ok(sawPlainAnswer, 'must force a no-tools synthesize round')
  assert.ok(/工作台|server\/index|优化/.test(String(result.content || '')), 'final answer should be substantive')
  assert.ok(streamed.some((line) => /证据已足够/.test(line)), 'should emit evidence-enough cue')
} finally {
  globalThis.fetch = originalFetch
  fs.rmSync(temp, { recursive: true, force: true })
}

console.log('check-host-readonly-answer-closure: ok')
