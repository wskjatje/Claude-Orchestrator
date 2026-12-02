#!/usr/bin/env node
/**
 * 闸门：任务链 P2（Skill 可编辑 / MCP 建议 / 单步重跑 / 快捷去重 / 自主学习 plan-first）
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const support = require(path.join(root, 'server/cad-support.cjs'))

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8')
}

const meta = support.parseAgentMarkdownMeta(`---
name: Demo
skills: [a, b]
mcps: [memory, filesystem]
---
# Demo
`)
assert.deepEqual(meta.skills, ['a', 'b'])
assert.deepEqual(meta.mcps, ['memory', 'filesystem'])

const chains = read('web/src/routes/chains.tsx')
assert.match(chains, /SkillStemMultiSelect/, 'ui: 步骤 Skill 可编辑')
assert.match(chains, /suggestedMcpIdsForAgent/, 'ui: MCP 建议')
assert.match(chains, /应用 Agent 建议 MCP/, 'ui: 一键应用 MCP 建议')
assert.match(chains, /collectRerunTaskIds/, 'ui: 单步重跑收集下游')
assert.match(chains, /从该步重跑/, 'ui: 从该步重跑按钮')
assert.match(chains, /仅重新验收/, 'ui: 仅重新验收按钮')
assert.match(
  read('web/src/components/chain-plan-preview-host.tsx'),
  /重新生成会丢掉当前预览/,
  'ui: 重新生成需确认',
)
assert.match(chains, /resolveChainStepSkills\(agentName, agents, undefined, explicitSkills\)/, 'ui: 保存保留显式 skills')

const index = read('web/src/routes/index.tsx')
assert.match(index, /item\.templateId === template\.id/, 'ui: 快捷触发按 templateId 去重')
assert.match(index, /已打开已有/, 'ui: 复用已有链提示')

const learn = read('web/src/lib/automated-self-learning.ts')
assert.match(learn, /chainStepCountForLearning/, 'learn: plan-first 步数')
assert.match(learn, /orchestrationListChainRuns/, 'learn: 喂入运行 manifest')
assert.match(learn, /AUTO_SELF_LEARNING_STORAGE_KEY/, 'learn: 设置项存储键')

const settings = read('web/src/routes/settings.tsx')
assert.match(settings, /完成后自动复盘/, 'settings: 复盘开关')
assert.match(settings, /setAutoSelfLearningEnabled/, 'settings: 写入开关')

const orch = read('web/src/hooks/use-orchestration-execution.tsx')
assert.match(orch, /runAutomatedSelfLearningAfterChain/, 'orch: 完成后触发复盘')
assert.match(orch, /wasRunning && !running/, 'orch: running→idle 边沿触发')

const defaults = read('web/src/lib/agent-skill-defaults.ts')
assert.match(defaults, /export function suggestedMcpIdsForAgent/, 'lib: MCP 建议助手')
assert.match(defaults, /步骤显式 skills 非空/, 'lib: 步骤 skills 优先')

console.log('check-chain-p2: ok')
