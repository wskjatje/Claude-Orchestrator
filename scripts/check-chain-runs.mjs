#!/usr/bin/env node
/**
 * 闸门：任务链运行历史归档 + 完成摘要（P1-8）。
 *
 * - archiveChainRun 写入 .claudecode/orchestration/chain-runs/；
 * - listChainRuns / getChainRun 可读最近清单；
 * - buildChainRunChatSummary 逐步列出状态 / 失败 / 产物；
 * - cad-bridge 在终态 finalize 时归档并写聊天摘要；preload/桥接暴露 list/get RPC。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-runs-gate-'))
process.env.CLAUDE_ORCHESTRATOR_USER_DATA = tempUserData

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8')
}

function assert(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg)
    process.exitCode = 1
  } else {
    console.log('ok:', msg)
  }
}

const chains = require(path.join(root, 'server/orchestration-chains.cjs'))

try {
  // 1) 行为：归档清单含步骤状态 / 证据 / 产物 / 耗时 / 错误
  const archived = chains.archiveChainRun({
    chainId: 'demo-chain',
    chainName: '演示链',
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:01:00.000Z',
    status: 'partial_success',
    inputs: { task: '修登录' },
    source: 'check-chain-runs',
    lastError: '第二步超时',
    steps: [
      {
        taskId: 't1',
        agentName: 'frontend',
        instruction: '改登录页',
        skills: ['ui'],
        mcps: [],
        model: 'local-a',
        execution: {
          status: 'passed',
          evidence: '已改 Login.tsx',
          artifacts: ['web/src/Login.tsx'],
          durationMs: 1200,
        },
      },
      {
        taskId: 't2',
        agentName: 'qa',
        instruction: '回归',
        execution: {
          status: 'failed',
          evidence: '超时',
          artifacts: [],
          durationMs: 800,
        },
        error: '超时',
      },
    ],
  })
  assert(archived.ok && archived.run?.runId, 'archive: 写入运行清单成功')
  assert(archived.run.status === 'partial_success', 'archive: 保留 overall status')
  assert(archived.run.inputs?.task === '修登录', 'archive: 保留 inputs')
  assert(archived.run.steps?.[0]?.status === 'passed', 'archive: 步骤 status=passed')
  assert(archived.run.steps?.[0]?.artifacts?.[0] === 'web/src/Login.tsx', 'archive: 步骤 artifacts')
  assert(archived.run.steps?.[0]?.model === 'local-a', 'archive: 步骤 model')
  assert(archived.run.steps?.[1]?.status === 'failed', 'archive: 步骤 status=failed')
  assert(archived.run.steps?.[1]?.error === '超时', 'archive: 失败步骤 error')
  assert(fs.existsSync(archived.path), 'archive: 清单文件落盘')

  const listed = chains.listChainRuns('demo-chain', { limit: 5 })
  assert(listed.ok && listed.items.length === 1, 'list: 可列出最近运行')
  assert(listed.items[0].runId === archived.run.runId, 'list: runId 对齐')
  assert(listed.items[0].passedCount === 1 && listed.items[0].failedCount === 1, 'list: 通过/失败计数')

  const got = chains.getChainRun('demo-chain', archived.run.runId)
  assert(got.ok && got.run?.steps?.length === 2, 'get: 可读完整清单')

  // 2) 行为：完成摘要逐步列出状态 / 失败 / 产物（不再只有 Agent 计数）
  const summary = chains.buildChainRunChatSummary(archived.run.steps, {
    status: 'partial_success',
    lastError: '第二步超时',
  })
  assert(/【任务链执行完毕】/.test(summary), 'summary: 含完成标题')
  assert(/部分完成/.test(summary), 'summary: 含整体状态')
  assert(/\[通过\].*frontend/.test(summary), 'summary: 列出通过步骤')
  assert(/\[失败\].*qa/.test(summary), 'summary: 列出失败步骤')
  assert(/失败：超时/.test(summary), 'summary: 含失败原因')
  assert(/产物：web\/src\/Login\.tsx/.test(summary), 'summary: 含关键产物')
  assert(!/参与 Agent：/.test(summary), 'summary: 不再仅用 Agent 计数摘要')

  // 3) 源码：finalize 归档 + 更完整摘要 + RPC/桥接
  const bridge = read('server/cad-bridge.cjs')
  assert(/function finalizeChainRunArchiveAndSummary/.test(bridge), 'server: finalize 归档与摘要')
  assert(/archiveChainRun\(/.test(bridge), 'server: 调用 archiveChainRun')
  assert(/buildChainRunChatSummary\(/.test(bridge), 'server: 调用 buildChainRunChatSummary')
  assert(/CHAIN_RUN_TERMINAL/.test(bridge), 'server: 终态集合含 complete/pause/fail/partial')
  assert(/orchestration:listChainRuns/.test(bridge), 'server: listChainRuns RPC')
  assert(/orchestration:getChainRun/.test(bridge), 'server: getChainRun RPC')

  const chainsSrc = read('server/orchestration-chains.cjs')
  assert(/function archiveChainRun/.test(chainsSrc), 'chains: archiveChainRun')
  assert(/function listChainRuns/.test(chainsSrc), 'chains: listChainRuns')
  assert(/function getChainRun/.test(chainsSrc), 'chains: getChainRun')
  assert(/function buildChainRunChatSummary/.test(chainsSrc), 'chains: buildChainRunChatSummary')
  assert(/orchestration.*chain-runs|chain-runs/.test(chainsSrc), 'chains: 归档目录 chain-runs')

  assert(/orchestrationListChainRuns:/.test(read('desktop/preload.cjs')), 'desktop: preload listChainRuns')
  assert(/orchestrationGetChainRun:/.test(read('desktop/preload.cjs')), 'desktop: preload getChainRun')
  assert(/orchestrationListChainRuns:/.test(read('web/src/lib/install-desktop-bridge.ts')), 'web: bridge listChainRuns')
  assert(/orchestrationGetChainRun:/.test(read('web/src/lib/install-desktop-bridge.ts')), 'web: bridge getChainRun')
  assert(/orchestrationListChainRuns\?:/.test(read('web/src/types/desktop.d.ts')), 'types: listChainRuns')
  assert(/orchestrationGetChainRun\?:/.test(read('web/src/types/desktop.d.ts')), 'types: getChainRun')
  assert(
    /ChainRunHistoryPanel/.test(read('web/src/routes/chains.tsx')) &&
      /运行历史/.test(read('web/src/routes/chains.tsx')),
    'ui: 链详情展示运行历史',
  )

  if (process.exitCode) {
    console.error('\nchain-runs: FAILED')
  } else {
    console.log('\nchain-runs: PASSED')
  }
} finally {
  fs.rmSync(tempUserData, { recursive: true, force: true })
}
