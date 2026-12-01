/**
 * 超时耗尽恢复次数后：保留 Todo / 工具结果 / 已写入文件，不回滚；errorType=model-timeout。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'host-timeout-preserve-'))
const workspace = path.join(temp, 'workspace')
fs.mkdirSync(workspace, { recursive: true })
fs.writeFileSync(path.join(workspace, 'note.txt'), 'alpha\n', 'utf8')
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
let chatCount = 0

try {
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/api/version')) {
      return new Response(JSON.stringify({ version: '0.12.9' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (String(url).endsWith('/api/show')) {
      return new Response(JSON.stringify({
        capabilities: ['tools'],
        model_info: { 'qwen.context_length': 32_768 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (!String(url).endsWith('/api/chat')) throw new Error(`Unexpected URL: ${url}`)
    chatCount += 1
    if (chatCount === 1) {
      return new Response(JSON.stringify({
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{
            id: 'todo-1',
            type: 'function',
            function: {
              name: 'todo_write',
              arguments: {
                items: [
                  { id: 't1', title: '改 note', status: 'in_progress' },
                  { id: 't2', title: '收尾', status: 'pending' },
                ],
              },
            },
          }],
        },
        done: true,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (chatCount === 2) {
      return new Response(JSON.stringify({
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{
            id: 'edit-1',
            type: 'function',
            function: {
              name: 'search_replace',
              arguments: {
                path: 'note.txt',
                old_string: 'alpha',
                new_string: 'beta',
              },
            },
          }],
        },
        done: true,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    // LOCAL_TIMEOUT_RECOVERY_MAX=2 → 连续超时直到耗尽
    throw new DOMException('Stream idle timeout', 'TimeoutError')
  }

  const result = await runHostAgentLoop({
    model: 'qwen2.5-coder:14b',
    userLine: '把 note.txt 的 alpha 改成 beta，并完成验证。',
    allowWrites: true,
    autoApplyWrites: true,
    interactionMode: 'agent',
    requireAppliedWrite: true,
    maxTurns: 8,
    requestId: 'fixture-timeout-preserve',
    onDelta: () => {},
  })

  assert.equal(result.ok, false)
  assert.equal(result.errorType, 'model-timeout')
  assert.equal(result.retryable, true)
  assert.equal(result.rolledBack, undefined)
  assert.match(String(result.error || ''), /本地模型响应超时/)
  assert.match(String(result.error || ''), /Ollama 0\.12\.9 在线/)
  assert.doesNotMatch(String(result.error || ''), /请启动 Ollama/)
  assert.match(fs.readFileSync(path.join(workspace, 'note.txt'), 'utf8'), /beta/)
  assert.ok(result.writtenPaths?.includes('note.txt'), 'writtenPaths preserved')
  assert.ok(
    Array.isArray(result.todos) && result.todos.some((item) => item.id === 't1'),
    'todos preserved for same-request resume',
  )
  assert.ok(
    Array.isArray(result.toolTrace) && result.toolTrace.some((item) => item.tool === 'search_replace'),
    'toolTrace preserved',
  )
  console.log('ok: timeout preserves Todo/tools/files without rollback')
} finally {
  globalThis.fetch = originalFetch
  fs.rmSync(temp, { recursive: true, force: true })
}
