import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mock } from 'node:test'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'host-ollama-recovery-'))
const workspace = path.join(temp, 'workspace')
fs.mkdirSync(workspace, { recursive: true })
fs.writeFileSync(path.join(workspace, 'README.md'), '{"message":"fixture {json}"}\n', 'utf8')
fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test.cjs' } }))
fs.writeFileSync(path.join(workspace, 'test.cjs'), `
  const fs = require('node:fs')
  const assert = require('node:assert/strict')
  assert.equal(JSON.parse(fs.readFileSync('README.md', 'utf8')).message, 'changed {json}')
`)
process.env.CLAUDE_ORCHESTRATOR_PROJECT_ROOT = process.cwd()
process.env.CLAUDE_ORCHESTRATOR_USER_DATA = path.join(temp, 'user-data')
process.env.WORKBENCH_WORKSPACE = workspace

const store = await import('../server/store.mjs')
store.saveWorkspace(workspace)
store.saveChatSettings({
  model: 'qwen2.5-coder:14b',
  localOllamaModel: 'qwen2.5-coder:14b',
  localModelCatalog: ['qwen2.5-coder:14b'],
  chatEnabledLocalModels: ['qwen2.5-coder:14b'],
  orchestrationMode: 'local-mcp',
  ollamaBase: 'http://ollama-fixture:11434',
})
const { runHostAgentLoop } = await import('../server/host-agent-loop.mjs')
const originalFetch = globalThis.fetch
const chatBodies = []

try {
  mock.timers.enable({ apis: ['setTimeout'] })
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/show')) {
      return new Response(JSON.stringify({ capabilities: ['tools'], model_info: { 'qwen.context_length': 32_768 } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    if (!String(url).endsWith('/api/chat')) throw new Error(`Unexpected URL: ${url}`)
    const body = JSON.parse(init.body)
    chatBodies.push(body)
    const invalidHistoryCall = body.messages
      ?.filter((message) => message?.role === 'assistant')
      .flatMap((message) => Array.isArray(message.tool_calls) ? message.tool_calls : [])
      .find((call) => typeof call?.function?.arguments !== 'object' || call.function.arguments === null)
    if (invalidHistoryCall) {
      return new Response(JSON.stringify({ error: "Value looks like object, but can't find closing '}' symbol" }), { status: 400 })
    }
    if (chatBodies.length === 1) {
      // Ollama 在处理较长输入时，连接已建立但仍未发送响应头。
      mock.timers.tick(75_000)
      init.signal.throwIfAborted()
      return new Response(JSON.stringify({
        message: {
          role: 'assistant', content: '',
          tool_calls: [{ id: 'read-1', type: 'function', function: { name: 'read_file', arguments: { path: 'README.md' } } }],
        },
        done: true,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (chatBodies.length === 2) {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    }
    if (chatBodies.length === 3) {
      return new Response(JSON.stringify({
        message: {
          role: 'assistant', content: '',
          tool_calls: [{
            id: 'edit-1', type: 'function', function: {
              name: 'search_replace',
              arguments: {
                path: 'README.md', old_string: 'fixture {json}', new_string: 'changed {json}',
              },
            },
          }],
        },
        done: true,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ message: { role: 'assistant', content: 'README 已修改完成。' }, done: true }), {
      status: 200, headers: { 'content-type': 'application/json' },
    })
  }

  const result = await runHostAgentLoop({
    model: 'qwen2.5-coder:14b',
    userLine: '把 README.md 中的 fixture 改为 changed，并完成验证。',
    allowWrites: true,
    autoApplyWrites: true,
    interactionMode: 'agent',
    requireAppliedWrite: true,
    maxTurns: 5,
    requestId: 'fixture-recovery',
    onDelta: () => {},
  })
  assert.equal(result.ok, true, `${result.error}\n${JSON.stringify(result.toolTrace, null, 2)}`)
  assert.ok(chatBodies.length >= 4, 'timeout recovery must continue through read, edit, and final response')
  assert.ok(chatBodies.every((body) => body.tools?.length), 'every execution request retains the full native tools schema')
  assert.ok(chatBodies[2].messages.some((message) => message.role === 'tool'), 'tool history remains intact')
  assert.ok(
    chatBodies[2].messages.some((message) => message.role === 'tool' && /fixture/.test(String(message.content || ''))),
    'timeout recovery preserves the real tool result instead of replacing it with a guessed summary',
  )
  for (const body of chatBodies.slice(2)) {
    for (const message of body.messages.filter((item) => item.role === 'assistant')) {
      for (const call of message.tool_calls || []) {
        assert.equal(typeof call.function.arguments, 'object', 'Ollama assistant tool history keeps arguments as an object')
      }
    }
  }
  assert.match(fs.readFileSync(path.join(workspace, 'README.md'), 'utf8'), /changed \{json\}/)
  assert.equal(result.verified, true)
  console.log('ok: Host accepts a slow Ollama first response and preserves tool history on timeout')
} finally {
  mock.timers.reset()
  globalThis.fetch = originalFetch
  fs.rmSync(temp, { recursive: true, force: true })
}
