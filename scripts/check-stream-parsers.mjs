import assert from 'node:assert/strict'
import fs from 'node:fs'
import { readOllamaStream, readOpenAiStream } from '../server/host-agent-loop.mjs'
import { createDeltaBatcher } from '../server/message-delta-batch.mjs'

function responseInChunks(body, chunkSize = 7) {
  const bytes = new TextEncoder().encode(body)
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        controller.enqueue(bytes.slice(i, i + chunkSize))
      }
      controller.close()
    },
  })
  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
}

const deltas = []
const sse = [
  'data: {"choices":[{"delta":{"content":"重复的的"}}]}\r\n\r\n',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","function":{"name":"read_","arguments":"{\\"path\\":"}}]}}]}\n\n',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"file","arguments":"\\"README.md\\"}"}}]}}]}\n\n',
  'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}}\n\n',
  'data: [DONE]\n\n',
].join('')
const cloud = await readOpenAiStream(responseInChunks(sse, 5), { onDelta: (x) => deltas.push(x) })
assert.equal(deltas.join(''), '重复的的', 'UTF-8 content survives arbitrary SSE chunk boundaries')
assert.equal(cloud.message.tool_calls.length, 1)
assert.equal(cloud.message.tool_calls[0].function.name, 'read_file')
assert.deepEqual(JSON.parse(cloud.message.tool_calls[0].function.arguments), { path: 'README.md' })
assert.deepEqual(cloud.usage, { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 })

const ollamaDeltas = []
const ollama = await readOllamaStream(responseInChunks([
  '{"message":{"role":"assistant","content":"的的的"},"done":false}\n',
  '{"message":{"role":"assistant","content":"完成"},"done":true,"prompt_eval_count":21,"eval_count":4}',
].join(''), 3), { onDelta: (x) => ollamaDeltas.push(x) })
assert.equal(ollamaDeltas.join(''), '的的的完成')
assert.equal(ollama.message.content, '的的的完成')
assert.deepEqual(ollama.usage, { prompt_tokens: 21, completion_tokens: 4, total_tokens: 25 })
await assert.rejects(readOllamaStream(responseInChunks(
  '{"message":{"content":"部分结果"},"done":false}\n',
), {}), /响应流已中断/)

// 流式增量合批：同回合合并、顺序不变、可强制 flush、不同回合互不影响。
{
  const emitted = []
  const scheduled = []
  let cancelled = 0
  const batcher = createDeltaBatcher({
    schedule: (fn) => { scheduled.push(fn); return { unref() {} } },
    cancel: () => { cancelled += 1 },
  })
  const emit = (text) => emitted.push(text)
  batcher.push(emit, 'req-1', '你')
  batcher.push(emit, 'req-1', '好')
  batcher.push(emit, 'req-2', 'B')
  assert.deepEqual(emitted, [], 'deltas wait for the flush window')
  assert.equal(scheduled.length, 2, 'one timer per request')
  for (const fire of scheduled.splice(0)) fire()
  assert.deepEqual(emitted, ['你好', 'B'], 'one emission per request, content preserved, order kept')
  batcher.push(emit, 'req-1', 'X')
  const cancelledBefore = cancelled
  batcher.flush('req-1')
  assert.equal(emitted.includes('X'), true, 'explicit flush sends immediately')
  assert.equal(cancelled, cancelledBefore + 1, 'explicit flush cancels the pending timer')
  batcher.push(emit, 'req-3', 'Z')
  batcher.flushAll()
  assert.equal(emitted.includes('Z'), true, 'flushAll drains every pending request')
  batcher.push(emit, '', 'ignored')
  batcher.push(emit, 'req-4', '')
  assert.equal(batcher.pendingCount(), 0, 'empty request/chunk is ignored')
}
const handlersSrc = fs.readFileSync(new URL('../server/handlers.mjs', import.meta.url), 'utf8')
assert.match(handlersSrc, /createDeltaBatcher/, 'bridge batches message_delta')
assert.match(
  handlersSrc,
  /agent_tool_event" \|\| channel === "host_agent_run_state"[\s\S]*?deltaBatcher\.flush\(requestId\)/,
  'tool events flush pending text first so ordering is preserved',
)

console.log('ok: SSE and Ollama streams preserve split UTF-8, repeated text, and fragmented tool calls; deltas batch per request')
