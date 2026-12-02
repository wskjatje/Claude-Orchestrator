#!/usr/bin/env node
/**
 * 闸门：链优化续作 —— 服务端 Skill 事实源 / 共用确认窗 / 仅重新验收 / 复盘回流
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8')
}

const bridge = read('server/cad-bridge.cjs')
assert.match(bridge, /resolvedSkills/, 'server: agent list 下发 resolvedSkills')
assert.match(bridge, /skillSource/, 'server: 标记 skill 来源')
assert.match(bridge, /已按 Agent 建议补全 MCP/, 'server: 空 mcps 回填 Agent frontmatter')
assert.match(
  bridge,
  /!Object\.prototype\.hasOwnProperty\.call\(item, 'mcps'\)/,
  'server: 显式空 mcps 不被回填覆盖',
)

assert.match(
  read('web/src/components/chain-plan-preview-host.tsx'),
  /ChainPlanConfirmDialog/,
  'ui: 共用确认宿主',
)
assert.match(read('web/src/lib/chain-plan-preview-store.ts'), /openChainPlanPreview/, 'store: open API')
assert.match(
  read('web/src/hooks/use-orchestration-execution.tsx'),
  /LazyChainPlanPreviewHost/,
  'orch: 挂载宿主',
)

const chat = read('web/src/lib/run-chain-from-chat.ts')
assert.match(chat, /openChainPlanPreview/, 'chat: 内联确认')
assert.doesNotMatch(chat, /请打开「任务链」页/, 'chat: 不再只引导跳转')

const chains = read('web/src/routes/chains.tsx')
assert.match(chains, /phase: "acceptance"/, 'ui: 仅重新验收走 acceptance 相位')
assert.match(chains, /用户请求仅重新验收/, 'ui: 验收文案')
assert.doesNotMatch(chains, /function ChainPlanDialog/, 'ui: 已移除本地重复确认窗')

const applySrc = read('web/src/lib/chain-optimization-apply.ts')
assert.match(applySrc, /parseChainOptimizations/, 'opt: 解析复盘 JSON')
assert.match(applySrc, /applyChainOptimizations/, 'opt: 应用建议到链')

// 内联复刻解析逻辑（避免 Node 直接 import .ts）
const BLOCK_RE =
  /```(?:json)?\s*(\{[\s\S]*?"chainOptimizations"\s*:\s*\[[\s\S]*?\][\s\S]*?\})\s*```/i
function parseChainOptimizations(text) {
  const raw = String(text || '')
  const fenced = raw.match(BLOCK_RE)
  const candidate =
    fenced?.[1] || raw.match(/\{[\s\S]*"chainOptimizations"\s*:\s*\[[\s\S]*\][\s\S]*\}/)?.[0]
  if (!candidate) return []
  try {
    const parsed = JSON.parse(candidate)
    if (!Array.isArray(parsed.chainOptimizations)) return []
    return parsed.chainOptimizations.filter((item) => item && typeof item === 'object')
  } catch {
    return []
  }
}

const tips = parseChainOptimizations(
  '总结\n```json\n{"chainOptimizations":[{"taskId":"t1","addSkills":["self_learning"],"addMcps":["memory"]}]}\n```\n',
)
assert.equal(tips.length, 1)
assert.equal(tips[0].taskId, 't1')
assert.deepEqual(tips[0].addSkills, ['self_learning'])
assert.equal(parseChainOptimizations('无建议').length, 0)

const learn = read('web/src/lib/automated-self-learning.ts')
assert.match(learn, /chainOptimizations/, 'learn: 要求输出优化 JSON')
assert.match(learn, /applyChainOptimizations/, 'learn: 自动应用建议')
assert.match(learn, /复盘清单/, 'learn: 短 checklist 代替全文 Skill')
assert.doesNotMatch(learn, /readClaudeSkillMarkdown\("self_learning\.md"\)/, 'learn: 不再硬读全文 Skill')

assert.match(read('web/src/lib/agent-skill-defaults.ts'), /resolvedSkills/, 'lib: 消费服务端 resolvedSkills')

const capsSrc = read('server/chain-capabilities.mjs')
assert.match(capsSrc, /SKILL_BODY_BUDGET = 2_500/, 'cap: Skill 摘录预算 ≤2.5k')
assert.match(capsSrc, /优先用 Read 阅读并遵循全文/, 'cap: 路径优先')

const bridgeSrc = read('server/cad-bridge.cjs')
assert.match(bridgeSrc, /PLANNER_DESC_MAX = 100/, 'planner: 描述截到 100')
assert.match(bridgeSrc, /PLANNER_AGENT_MAX = 40/, 'planner: 候选上限 40')
assert.match(bridgeSrc, /CHAIN_COMMON_RULES/, 'bridge: 链步通则统一追加')
assert.match(bridgeSrc, /stripEmbeddedMustDo/, 'bridge: 去掉模板内嵌 MUST_DO 重复')

const stepInstr = read('web/src/lib/chain-step-instruction.ts')
assert.match(stepInstr, /MUST_DO_POINTER/, 'step: 短指针')
assert.match(read('web/src/lib/chain-templates.ts'), /MUST_DO_POINTER/, 'templates: 用短指针')

console.log('check-chain-optimize: ok')
