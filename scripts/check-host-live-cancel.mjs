import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

const base = String(process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '')
const tagsResponse = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(5_000) })
assert.equal(tagsResponse.ok, true, `Ollama /api/tags returned HTTP ${tagsResponse.status}`)
const tags = await tagsResponse.json()
const models = Array.isArray(tags?.models) ? tags.models : []
const preferred = String(process.env.EVAL_MODEL || 'qwen2.5-coder:14b')
const selected = models.find((item) => item?.name === preferred) || models.find((item) =>
  Array.isArray(item?.capabilities) && item.capabilities.includes('completion'),
)
assert.ok(selected?.name, 'no local completion model is available for live cancellation')

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'host-live-cancel-'))
const workspace = path.join(temp, 'workspace')
fs.mkdirSync(workspace, { recursive: true })
fs.writeFileSync(path.join(workspace, 'README.md'), '# cancellation fixture\n', 'utf8')
process.env.CLAUDE_ORCHESTRATOR_PROJECT_ROOT = process.cwd()
process.env.CLAUDE_ORCHESTRATOR_USER_DATA = path.join(temp, 'user-data')
process.env.WORKBENCH_WORKSPACE = workspace

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
try {
  const store = await import('../server/store.mjs')
  const { abortHostAgent, runHostAgentLoop } = await import('../server/host-agent-loop.mjs')
  store.saveWorkspace(workspace)

  // 本地模型是否愿意输出长文本并不稳定：coding 模型偶尔把长文请求当成检索任务，
  // 在正文里输出工具 JSON，被协议守卫提前结束，测不到“流式进行中取消”。
  // 因此按候选模型逐个尝试，只要有一个真实进入流式并取消即可。
  const candidates = [selected, ...models].filter((item, index, list) =>
    item?.name &&
    Array.isArray(item.capabilities) && item.capabilities.includes('completion') &&
    list.findIndex((other) => other?.name === item.name) === index,
  ).slice(0, 4)
  let cancelled = null
  const failures = []
  for (const [index, candidate] of candidates.entries()) {
    store.saveChatSettings({
      model: candidate.name,
      localOllamaModel: candidate.name,
      localModelCatalog: [candidate.name],
      chatEnabledLocalModels: [candidate.name],
      orchestrationMode: 'local-mcp',
      ollamaBase: base,
    })
    const requestId = `live-cancel-${process.pid}-${index}`
    let abortStartedAt = 0
    let abortResult = null
    const triggerAbort = () => {
      if (abortStartedAt) return
      abortStartedAt = performance.now()
      abortResult = abortHostAgent(requestId, { source: 'user-stop' })
    }
    const fallbackTimer = setTimeout(triggerAbort, 5_000)
    const result = await Promise.race([
      runHostAgentLoop({
        model: candidate.name,
        userLine: '请用中文写一篇约八百字的文章，描述秋天清晨在山间徒步的见闻，不要提及代码或项目。',
        interactionMode: 'ask',
        systemConstraint: '本轮只需用自然语言回答，禁止调用任何工具或输出工具 JSON。',
        allowWrites: false,
        autoApplyWrites: false,
        maxTurns: 2,
        requestId,
        onDelta: triggerAbort,
      }),
      sleep(10_000).then(() => ({ timedOutWaitingForAbort: true })),
    ])
    clearTimeout(fallbackTimer)
    const abortMs = abortStartedAt ? Math.round(performance.now() - abortStartedAt) : Infinity
    if (abortResult?.ok === true && result?.aborted === true) {
      cancelled = { candidate, requestId, abortMs }
      break
    }
    failures.push(`${candidate.name}: ${String(result?.error || (result?.timedOutWaitingForAbort ? 'timeout' : 'not aborted')).slice(0, 120)}`)
  }

  assert.ok(cancelled, `no local model reached live cancellation: ${failures.join('；')}`)
  assert.ok(cancelled.abortMs < 300, `live host cancellation took ${cancelled.abortMs}ms (expected <300ms)`)
  assert.deepEqual(
    abortHostAgent(cancelled.requestId, { source: 'user-stop' }),
    { ok: false },
    'completed cancellation must leave no active request',
  )

  console.log(`check-host-live-cancel: ok (${cancelled.candidate.name}, ${cancelled.abortMs}ms)`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
