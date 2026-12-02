#!/usr/bin/env node
/**
 * 闸门：任务链运行输入 + 入口一致性。
 *
 * - server/chain-inputs.cjs 的 schema 归一化、必填校验、{key} 替换；
 * - 运行输入只参与执行时替换，不写回链定义（旧链行为不变）；
 * - 所有执行入口统一传 source/inputs 到 orchestration:startChainRun；
 * - Web 与桌面共用同一 RPC 桥（install-desktop-bridge + desktop.d.ts）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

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

const inputs = require(path.join(root, 'server/chain-inputs.cjs'))
const chains = require(path.join(root, 'server/orchestration-chains.cjs'))

// 1) schema 归一化：去掉非法/重复键，补齐 label/default 形态
const schema = inputs.normalizeChainInputSchema([
  { key: 'task', label: '任务', required: true },
  { key: 'task', label: '重复' },
  { key: '9bad' },
  { key: 'env', default: 'dev' },
])
assert(schema.length === 2 && schema[0].key === 'task' && schema[1].key === 'env', 'inputs: schema 去重并过滤非法键')
assert(schema[0].required === true && schema[1].default === 'dev', 'inputs: required/default 被保留')

// 2) 必填校验与默认值
const missing = inputs.resolveChainInputs(schema, { env: 'prod' })
assert(!missing.ok && missing.missing.includes('task'), 'inputs: 缺失必填字段时失败')
const filled = inputs.resolveChainInputs(schema, { task: '  评审登录流程  ' })
assert(filled.ok && filled.values.task === '评审登录流程' && filled.values.env === 'dev', 'inputs: 输入去空格并合并默认值')

// 3) 占位符替换：已知键替换，未知键原样保留
const replaced = inputs.substituteChainInputs('执行 {task}，环境 {env}，未知 {other}', filled.values)
assert(replaced === '执行 评审登录流程，环境 dev，未知 {other}', 'inputs: 只替换已声明键')

// 4) 链定义 round-trip：inputSchema 保留，runInputs 不进入定义
const state = chains.normalizeState({
  status: 'idle',
  inputSchema: [{ key: 'task', label: '任务', required: true }],
  runInputs: { task: 'A' },
  steps: [{ agentName: 'a', instruction: '做 {task}' }],
})
assert(state.inputSchema?.[0]?.key === 'task', 'chains: normalizeState 保留 inputSchema')
assert(state.steps[0].instruction === '做 {task}', 'chains: 替换不写回步骤 instruction')

// 5) 服务端执行：startChainRun 接收/校验 inputs，并在步骤执行时替换
const bridge = read('server/cad-bridge.cjs')
assert(/resolveChainInputs\(schema, providedInputs\)/.test(bridge), 'server: startChainRun 按 schema 解析输入')
assert(/runInputs: resolvedInputs\.values/.test(bridge), 'server: 解析后的输入写入 runInputs')
assert(/substituteChainInputs\(String\(step\.instruction/.test(bridge), 'server: 步骤执行时替换 {key}')
assert(
  /normalizeChainInputSchema\((?:loaded\.)?state\??\.inputSchema\)/.test(bridge),
  'server: 输入 schema 从当前链读取（非写死）',
)

// 6) 所有入口统一 source/inputs（P0）
assert(/source: "chains-page"/.test(read('web/src/routes/chains.tsx')), 'entry: 任务链页传 source')
assert(/source: "chat-quick-trigger"/.test(read('web/src/routes/index.tsx')), 'entry: 聊天快捷链传 source')
assert(/source: "chat-command"/.test(read('web/src/lib/run-chain-from-chat.ts')), 'entry: /chain run 传 source')
assert(/source: "wbs-sync"/.test(read('web/src/routes/index.tsx')), 'entry: WBS 同步链传 source')
assert(/source: "chat-continue"/.test(read('web/src/hooks/use-chat-send.ts')), 'entry: 聊天继续执行传 source')
assert(
  !/api\.orchestrationStartChainRun\(\{/.test(read('web/src/hooks/use-chat-send.ts')),
  'entry: 聊天继续执行不再绕过统一 runner',
)
assert(
  /payload\.state\.inputSchema === undefined/.test(read('server/orchestration-chains.cjs')),
  'server: 重置进度等旧调用不会清空 inputSchema',
)

// 7) Web/桌面共用通道：runner 透传 inputs/source，桥接与类型同步
const runner = read('web/src/lib/orchestration-chain-runner.ts')
assert(/inputs: opts\.inputs/.test(runner) && /source: opts\.source/.test(runner), 'runner: 透传 inputs/source')
const bridgeTs = read('web/src/lib/install-desktop-bridge.ts')
assert(/inputs\?: Record<string, string>/.test(bridgeTs) && /source\?: string/.test(bridgeTs), 'bridge: startChainRun 暴露 inputs/source')
const types = read('web/src/types/desktop.d.ts')
assert(/inputSchema\?: ChainInputField\[\]/.test(types) && /runInputs\?: Record<string, string>/.test(types), 'types: 链状态声明 inputSchema/runInputs')

// 8) 任务链页执行前弹输入框，聊天单字段链可直接带任务
const chainsPage = read('web/src/routes/chains.tsx')
assert(/ChainRunInputsDialog/.test(chainsPage), 'ui: 执行前运行输入弹窗')
assert(/validateChainInputSchema/.test(chainsPage), 'ui: 保存前校验字段名')
assert(
  !/ChainInputsEditor/.test(chainsPage) && !/高级：运行输入字段/.test(chainsPage),
  'ui: 任务分发已取代高级运行输入编辑入口',
)
assert(
  /const preparedInputs = prepareInputSchema\(detailInputs\)/.test(chainsPage) &&
    /inputSchema: preparedInputs\.schema/.test(chainsPage),
  'ui: 旧链接的已声明字段保存时原样保留（不再编辑）',
)
assert(/pickChatTaskFieldKey/.test(read('web/src/lib/run-chain-from-chat.ts')), 'chat: 单字段链内联任务映射')

if (process.exitCode) {
  console.error('\nchain-run-inputs: FAILED')
} else {
  console.log('\nchain-run-inputs: PASSED')
}
