import assert from 'node:assert/strict'
import {
  createModelResponseDeadline,
  fetchModelResponse,
  hostToolsForMode,
  isModelTimeoutError,
  isVerificationCommand,
  parseSemanticIntentLabel,
} from '../server/host-agent-loop.mjs'
import { TOOLS } from '../server/tool-registry.mjs'
import fs from 'node:fs'

let calls = 0
globalThis.fetch = async () => {
  calls += 1
  return new Response('limited', { status: 429, headers: { 'retry-after': '2' } })
}
const controller = new AbortController()
const pending = fetchModelResponse('https://provider.invalid/chat', { signal: controller.signal })
setTimeout(() => controller.abort(new Error('test cancelled')), 15)
await assert.rejects(pending, /test cancelled/)
assert.equal(calls, 1, 'abort during Retry-After backoff prevents another request')

let retryCalls = 0
let observedRetries = 0
globalThis.fetch = async () => {
  retryCalls += 1
  if (retryCalls <= 3) {
    return new Response('busy', { status: retryCalls === 1 ? 503 : 502, headers: { 'retry-after': '0' } })
  }
  return new Response('ok', { status: 200 })
}
const retried = await fetchModelResponse('https://provider.invalid/chat', {}, {
  onRetry: () => { observedRetries += 1 },
})
assert.equal(retried.status, 200)
assert.equal(retryCalls, 4, 'transient responses get at most three retries (four total attempts)')
assert.equal(observedRetries, 3, 'retry callback reports every retry')
assert.equal(
  isModelTimeoutError(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
  true,
  'Ollama stream timeout is classified as recoverable timeout',
)
assert.equal(isModelTimeoutError(new DOMException('Stream idle timeout', 'TimeoutError')), true)
assert.equal(isModelTimeoutError(new Error('user cancelled')), false)
assert.equal(typeof createModelResponseDeadline, 'function')
const hostSrc = fs.readFileSync(new URL('../server/host-agent-loop.mjs', import.meta.url), 'utf8')
assert.match(hostSrc, /createModelResponseDeadline/)
assert.doesNotMatch(
  hostSrc,
  /AbortSignal\.timeout\(\s*DEFAULT_REQUEST_TIMEOUT_MS\s*\)/,
  'chatOnce must not use fixed wall-clock AbortSignal.timeout',
)
assert.equal(parseSemanticIntentLabel('WRITE'), 'write')
assert.equal(parseSemanticIntentLabel('RUN'), 'run')
assert.equal(parseSemanticIntentLabel('```text\ncontinue\n```'), 'continue')
assert.equal(parseSemanticIntentLabel('WRITE，因为用户要修改文件'), null, 'router does not guess from explanations')

const askToolNames = hostToolsForMode('ask', TOOLS).map((tool) => tool.function.name)
for (const forbidden of [
  'search_replace', 'write_file', 'apply_patch', 'multi_edit', 'move_file', 'delete_file',
  'todo_write', 'run_command', 'run_tests',
]) {
  assert.equal(askToolNames.includes(forbidden), false, `Ask omits ${forbidden} at protocol boundary`)
}
for (const allowed of ['code_search', 'read_file', 'list_dir', 'glob', 'get_diagnostics', 'git_status']) {
  assert.equal(askToolNames.includes(allowed), true, `Ask keeps readonly tool ${allowed}`)
}

assert.equal(isVerificationCommand('node test.js'), true)
assert.equal(isVerificationCommand('npm run build'), true)
assert.equal(isVerificationCommand('graphify-out'), false)
assert.equal(isVerificationCommand('pip install graphify-out'), false)
assert.equal(isVerificationCommand('custom-check', '请运行 custom-check 验证结果'), true)
console.log('ok: bounded retry/cancel and verification-command contracts')
