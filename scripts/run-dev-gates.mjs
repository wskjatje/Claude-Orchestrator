#!/usr/bin/env node
/**
 * dev-gates 并行执行器。
 *
 * 原有 50+ 个源码级闸门互不依赖，串行执行只浪费时间；这里按并发池跑，
 * 浏览器烟雾（需要 Vite/Bridge）固定最后单独执行。
 *
 * 用法：node scripts/run-dev-gates.mjs [--concurrency=6] [--only=a,b]
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 并行组：纯 Node 断言，彼此不共享端口/临时目录。 */
const PARALLEL_GATES = [
  'check:turn-policy',
  'check:general-agent-route',
  'check:workspace-fidelity',
  'check:context-compact',
  'check:model-route',
  'check:shared-parity',
  'check:mcp-cli-gate',
  'check:incomplete-reply',
  'check:workspace-write-yaml',
  'check:workspace-write-no-guess',
  'check:turn-write-close',
  'check:cli-bash-echo',
  'check:web-tsc',
  'web:lint',
  'web:format:check',
  'check:markdown-enabled',
  'check:ui-smoke',
  'check:chain-run-inputs',
  'check:chain-dispatch',
  'check:chain-capabilities',
  'check:chain-p2',
  'check:chain-optimize',
  'check:chain-runs',
  'check:desktop-auto-update',
  'check:desktop-shell-path',
  'check:packaged-dependency-closure',
  'check:eslint-hot',
  'check:sticky-prompt',
  'check:cursor-parity-e2e',
  'check:cursor-process-write',
  'check:agent-adapters',
  'check:model-capability-cache',
  'check:tool-call-protocol',
  'check:stream-parsers',
  'check:host-retry-cancel',
  'check:host-stream-timeout',
  'check:host-timeout-preserve',
  'check:explicit-agent-cancel',
  'check:host-bridge-recovery',
  'check:workspace-command-cancel',
  'check:host-ollama-recovery',
  'check:host-prewrite-progress',
  'check:task-progress-ledger',
  'check:failure-taxonomy',
  'check:host-auto-continue',
  'check:host-deferred-tool-plan',
  'check:host-readonly-answer-closure',
  'check:host-read-pagination',
  'check:host-verification-closure',
  'check:edit-engine',
  'check:host-mcp-runtime',
  'check:host-edit-fallback',
  'check:host-file-tools',
  'check:workspace-test-detection',
  'check:turn-observability',
  'check:repository-map',
  'check:project-preview',
  'check:workspace-panel-tree',
  'check:workspace-file-lifecycle',
  'check:host-parity',
  'check:extension-closure',
  'check:diff-hunks',
  'check:agent-guardrails',
  'check:agent-retry-actions',
  'check:project-rules',
  'check:ollama-stream',
  'check:agent-eval',
]

/** 需要真实服务/浏览器的闸门：必须最后串行。 */
const SERIAL_GATES = ['check:ui-playwright']

function parseArgs(argv) {
  let concurrency = 6
  let only = null
  for (const arg of argv) {
    const m = /^--concurrency=(\d+)$/.exec(arg)
    if (m) concurrency = Math.max(1, Number(m[1]) || 1)
    const o = /^--only=(.+)$/.exec(arg)
    if (o) only = new Set(o[1].split(',').map((s) => s.trim()).filter(Boolean))
  }
  return { concurrency, only }
}

function runGate(name, { isolateState = false } = {}) {
  return new Promise((resolve) => {
    const started = Date.now()
    const env = { ...process.env }
    const stateDir = isolateState ? mkdtempSync(path.join(os.tmpdir(), 'workbench-gate-')) : null
    if (stateDir) {
      delete env.CLAUDE_ORCHESTRATOR_USER_DATA
      env.CLAUDE_ORCHESTRATOR_PROJECT_ROOT = stateDir
    }
    const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', name], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { out += chunk })
    child.on('error', (error) => { out += String(error) })
    child.on('close', (code) => {
      if (stateDir) rmSync(stateDir, { recursive: true, force: true })
      resolve({ name, code: code ?? 1, out, ms: Date.now() - started })
    })
  })
}

async function runPool(names, concurrency) {
  const queue = [...names]
  const results = []
  async function worker() {
    for (;;) {
      const name = queue.shift()
      if (!name) return
      const result = await runGate(name, { isolateState: true })
      // 按闸门整体输出，避免多个进程的输出交错
      process.stdout.write(`\n──── ${result.code === 0 ? 'ok' : 'FAIL'} ${name} (${(result.ms / 1000).toFixed(1)}s)\n`)
      if (result.out.trim()) process.stdout.write(`${result.out.trimEnd()}\n`)
      results.push(result)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, names.length) }, worker))
  return results
}

const { concurrency, only } = parseArgs(process.argv.slice(2))
const parallel = only ? PARALLEL_GATES.filter((n) => only.has(n)) : PARALLEL_GATES
const serial = only ? SERIAL_GATES.filter((n) => only.has(n)) : SERIAL_GATES
if (only && !parallel.length && !serial.length) {
  console.error(`没有匹配的闸门：${[...only].join(', ')}`)
  process.exit(1)
}

const started = Date.now()
console.log(`dev-gates: ${parallel.length} 并行（并发 ${concurrency}）+ ${serial.length} 串行`)
const results = await runPool(parallel, concurrency)
for (const name of serial) {
  const result = await runGate(name)
  process.stdout.write(`\n──── ${result.code === 0 ? 'ok' : 'FAIL'} ${name} (${(result.ms / 1000).toFixed(1)}s)\n`)
  if (result.out.trim()) process.stdout.write(`${result.out.trimEnd()}\n`)
  results.push(result)
}

const failed = results.filter((entry) => entry.code !== 0)
const seconds = ((Date.now() - started) / 1000).toFixed(1)
if (failed.length) {
  console.error(`\ndev-gates FAILED in ${seconds}s: ${failed.map((entry) => entry.name).join(', ')}`)
  process.exit(1)
}
console.log(`\ndev-gates PASSED in ${seconds}s (${results.length} gates)`)
