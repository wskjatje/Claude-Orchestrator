/**
 * 回归：独立验证响应头时限与流式空闲时限。
 */
import assert from 'node:assert/strict'
import {
  createModelResponseDeadline,
  isModelTimeoutError,
  readOllamaStream,
} from '../server/host-agent-loop.mjs'
import {
  DEFAULT_RESPONSE_HEADERS_TIMEOUT_MS,
  DEFAULT_LOCAL_RESPONSE_HEADERS_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
} from '../shared/context-budget.mjs'

assert.ok(DEFAULT_LOCAL_RESPONSE_HEADERS_TIMEOUT_MS > DEFAULT_RESPONSE_HEADERS_TIMEOUT_MS)
assert.equal(DEFAULT_STREAM_IDLE_TIMEOUT_MS, 180_000)

{
  const timed = createModelResponseDeadline({
    headersTimeoutMs: 40,
    idleTimeoutMs: 5_000,
  })
  const started = Date.now()
  await new Promise((resolve) => {
    timed.signal.addEventListener('abort', resolve, { once: true })
  })
  timed.dispose()
  assert.ok(Date.now() - started < 500, 'header timeout should fire quickly without waiting for idle')
  assert.equal(isModelTimeoutError(timed.signal.reason), true)
  assert.match(String(timed.signal.reason?.message || ''), /等待模型响应头超时/)
}

{
  const chunks = [
    '{"message":{"role":"assistant","content":"a"},"done":false}\n',
    '{"message":{"role":"assistant","content":"b"},"done":false}\n',
    '{"message":{"role":"assistant","content":"c"},"done":true}\n',
  ]
  let index = 0
  const stream = new ReadableStream({
    async pull(controller) {
      if (index >= chunks.length) {
        controller.close()
        return
      }
      // 总墙钟远超 idle，但块之间有活动 → 不应因「整段三分钟」被杀
      await new Promise((r) => setTimeout(r, 35))
      controller.enqueue(new TextEncoder().encode(chunks[index]))
      index += 1
    },
  })
  const timed = createModelResponseDeadline({
    headersTimeoutMs: 5_000,
    idleTimeoutMs: 80,
  })
  timed.markHeadersReceived()
  const response = new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  })
  const result = await readOllamaStream(response, {
    signal: timed.signal,
    onStreamActivity: () => timed.touch(),
  })
  timed.dispose()
  assert.equal(result.message.content, 'abc')
  assert.equal(timed.signal.aborted, false, 'active stream must survive beyond a single idle window')
}

{
  const stream = new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(
        '{"message":{"role":"assistant","content":"hi"},"done":false}\n',
      ))
      // 首包后长时间无数据 → 空闲超时
      await new Promise((r) => setTimeout(r, 120))
      try {
        controller.enqueue(new TextEncoder().encode(
          '{"message":{"role":"assistant","content":"late"},"done":true}\n',
        ))
        controller.close()
      } catch {
        /* aborted reader may reject enqueue */
      }
    },
  })
  const timed = createModelResponseDeadline({
    headersTimeoutMs: 5_000,
    idleTimeoutMs: 50,
  })
  timed.markHeadersReceived()
  const response = new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  })
  await assert.rejects(
    () => readOllamaStream(response, {
      signal: timed.signal,
      onStreamActivity: () => timed.touch(),
    }),
    (err) => isModelTimeoutError(err),
  )
  timed.dispose()
}

console.log('ok: response header and stream idle deadlines are independent')
