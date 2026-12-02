#!/usr/bin/env node
/**
 * 闸门：任务链「按输入自动分发」。
 *
 * - dispatch 只认 auto；候选 Agent / 步数上限来自链定义，不写死具体 Agent；
 * - run-scoped plan 不进入链定义，重置进度会清掉计划；
 * - startChainRun 只接受校验过的计划（预览确认或 autoPlan 现场生成）；
 * - 规划器复用当前会话模型，Web / 桌面共用同一 RPC；
 * - 聊天/快捷触发只生成草稿计划，须在任务链页逐条确认；页内固定/自动分发都走「执行任务 → 生成计划 → 确认」；
 * - 固定链的计划是确定性的（不改 Agent/顺序），自动分发链按候选池或流程模板生成。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-dispatch-gate-'))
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
  // 1) dispatch 归一化：只认 auto，候选去重、上限收敛
  assert(chains.normalizeDispatch(null) === null, 'dispatch: 缺省/固定模式归一为 null')
  assert(chains.normalizeDispatch({ mode: 'fixed' }) === null, 'dispatch: fixed 不写入定义')
  const auto = chains.normalizeDispatch({
    mode: 'auto',
    candidateAgents: ['a.md', 'a', 'b', '', '  b  '],
    maxSteps: 99,
  })
  assert(auto?.mode === 'auto', 'dispatch: auto 被保留')
  assert(auto.candidateAgents.join(',') === 'a,b', 'dispatch: 候选 Agent 去重并去掉 .md')
  assert(auto.maxSteps === 20, 'dispatch: maxSteps 上限收敛到 20')
  assert(
    chains.normalizeDispatch({ mode: 'auto', maxSteps: 0 }).maxSteps === 1,
    'dispatch: maxSteps 下限收敛到 1',
  )

  // 2) 自动分发链允许零固定步骤，也允许不声明运行输入（运行时提供「执行任务」）
  const noInput = chains.createOrchestrationChain({
    name: '缺输入',
    state: { dispatch: { mode: 'auto', candidateAgents: [], maxSteps: 5 }, steps: [] },
  })
  assert(noInput.ok, 'chains: 自动分发链不声明运行输入也可创建')

  const created = chains.createOrchestrationChain({
    name: '按输入分发',
    state: {
      inputSchema: [{ key: 'task', label: '任务', required: true }],
      dispatch: { mode: 'auto', candidateAgents: ['a', 'b'], maxSteps: 5 },
      steps: [],
      plan: [{ agentName: 'a', instruction: '不应进入定义' }],
    },
  })
  assert(created.ok && created.chain, 'chains: 自动分发链可零步骤创建')
  assert(created.chain.state.dispatch?.mode === 'auto', 'chains: 创建后保留 dispatch')
  assert(!created.chain.state.plan, 'chains: 创建时 plan 不写入链定义')
  assert(created.chain.stepCount === 0, 'chains: 自动分发链未生成计划时 stepCount=0')

  // 2b) 自动分发 + 已搭建流程：步骤作为模板保留，按模板展示流程规模
  const templated = chains.createOrchestrationChain({
    name: '按流程分发',
    state: {
      inputSchema: [{ key: 'task', label: '任务', required: true }],
      dispatch: { mode: 'auto', candidateAgents: [], maxSteps: 3 },
      steps: [
        { agentName: 'qa', taskId: 't1', instruction: '测试 {task}' },
        { agentName: 'dev', taskId: 't2', instruction: '发布 {task}', depends_on: ['t1'] },
      ],
    },
  })
  assert(templated.ok && templated.chain.state.steps.length === 2, 'chains: 自动分发保留已搭建的流程步骤')
  assert(templated.chain.state.dispatch?.mode === 'auto', 'chains: 模板链仍是自动分发模式')
  assert(templated.chain.stepCount === 2, 'chains: 未生成计划时摘要按流程模板计数')
  assert(
    templated.chain.agentStems.length === 0,
    'chains: 自动分发仍按候选池决定聊天可见范围（空候选=所有 Agent）',
  )

  // 2c) 固定链同样支持本次 run 的计划（逐条确认后执行），但不写回定义
  const fixedWithPlan = chains.createOrchestrationChain({
    name: '固定流程确认执行',
    state: { steps: [{ agentName: 'a', taskId: 't1', instruction: '原步骤' }] },
  })
  chains.activateOrchestrationChain(fixedWithPlan.chain.id)
  chains.syncOrchestrationChainState({
    ...chains.getOrchestrationChain(fixedWithPlan.chain.id).chain.state,
    plan: [{ agentName: 'a', taskId: 't1', instruction: '本次确认后的任务' }],
  })
  const fixedRun = chains.getOrchestrationChain(fixedWithPlan.chain.id)
  assert(fixedRun.ok && fixedRun.chain.state.plan?.[0]?.instruction === '本次确认后的任务', 'chains: 固定链保留本次运行计划')
  assert(fixedRun.chain.stepCount === 1, 'chains: 固定链摘要按本次计划计数')
  assert(fixedRun.chain.state.steps[0].instruction === '原步骤', 'chains: 固定链定义步骤不被计划覆盖')

  // 3) run-scoped plan：只存在于活跃链/记录状态，重置进度清空
  const plan = [
    { agentName: 'a', taskId: 't1', instruction: '第一步' },
    { agentName: 'b', taskId: 't2', instruction: '第二步', depends_on: ['t1'] },
  ]
  chains.activateOrchestrationChain(created.chain.id)
  chains.syncOrchestrationChainState({ ...chains.getOrchestrationChain(created.chain.id).chain.state, plan })
  const withPlan = chains.getOrchestrationChain(created.chain.id)
  assert(withPlan.ok && withPlan.chain.state.plan?.length === 2, 'chains: run plan 写入活跃链状态')
  assert(withPlan.chain.stepCount === 2, 'chains: 摘要按计划步骤计数')

  const reset = chains.updateOrchestrationChain(created.chain.id, {
    state: { status: 'idle', currentIndex: 0, steps: [] },
  })
  assert(reset.ok, 'chains: 自动分发链可重置进度（零步骤）')
  assert(reset.chain.state.dispatch?.mode === 'auto', 'chains: 重置进度保留 dispatch')
  assert(reset.chain.state.inputSchema?.[0]?.key === 'task', 'chains: 重置进度保留运行输入')
  assert(!reset.chain.state.plan, 'chains: 重置进度清空本次计划')

  // 4) 切换到固定步骤时显式 clearing dispatch
  const fixed = chains.updateOrchestrationChain(created.chain.id, {
    state: {
      status: 'idle',
      currentIndex: 0,
      steps: [{ agentName: 'a', instruction: '固定步骤' }],
      inputSchema: [{ key: 'task', label: '任务', required: true }],
      dispatch: { mode: 'fixed' },
    },
  })
  assert(fixed.ok && !fixed.chain.state.dispatch, 'chains: fixed 显式清除自动分发配置')
  assert(fixed.chain.stepCount === 1, 'chains: 固定链按步骤计数')

  // 5) 源码：规划器、计划校验、执行路径、入口与 UI
  const bridge = read('server/cad-bridge.cjs')
  assert(/orchestration:planChainRun/.test(bridge), 'server: 提供 planChainRun 预览 RPC')
  assert(/function validateDispatchPlan/.test(bridge), 'server: 计划统一校验')
  assert(/function generateDispatchPlan/.test(bridge), 'server: 计划由服务端生成')
  assert(/function templateStepsOf/.test(bridge), 'server: 已搭建流程作为分发模板')
  assert(/function mergeTemplatePlan/.test(bridge), 'server: 计划按模板固定 Agent/顺序')
  assert(/已搭建的流程/.test(bridge), 'server: 规划器按流程模板补全任务')
  assert(/按流程模板直接分发/.test(bridge), 'server: 规划失败时可退回模板分发')
  assert(
    /const planDispatch = dispatch/.test(bridge) &&
      /dispatchForTemplate\(dispatch, templateStepsOf\(state\)\)/.test(bridge) &&
      /planDispatchForFixed\(state\)/.test(bridge),
    'server: 确认计划校验覆盖模板/固定链',
  )
  assert(
    /function prepareFixedPlan/.test(bridge) && /function planDispatchForFixed/.test(bridge),
    'server: 固定步骤也能生成带任务与操作范围的计划',
  )
  assert(/本次执行任务/.test(bridge), 'server: 固定计划把执行任务带入每一步')
  assert(/required: Boolean\(dispatch\)/.test(bridge), 'server: 未声明字段时两种模式都提供执行任务入口')
  assert(
    /AUTO_TASK_FIELD/.test(bridge) && /function resolveChainRunSchema/.test(bridge),
    'server: 未声明输入时运行时提供「执行任务」',
  )
  assert(
    /resolveChainRunSchema\(state, dispatch\)/.test(bridge),
    'server: 计划生成与执行共用运行输入口径',
  )
  assert(/操作范围/.test(bridge), 'server: 计划任务包含操作范围供确认')
  assert(/collectAgentMarkdownEntries/.test(bridge), 'server: 候选 Agent 来自用户配置，不写死')
  assert(
    /Array\.isArray\(payload\.plan\)/.test(bridge) && /payload\.autoPlan === true/.test(bridge),
    'server: start 接受确认计划或 autoPlan',
  )
  assert(/plan: planSteps \?\? undefined/.test(bridge), 'server: 计划写入本次 run 而非链定义')
  assert(
    /const runPlan = Array\.isArray\(loaded\.state\?\.plan\) \? loaded\.state\.plan : \[\]/.test(bridge) &&
      /const effectiveSteps = runPlan\.length \? runPlan : loaded\.state\?\.steps/.test(bridge),
    'server: 执行循环优先使用本次计划，旧入口退回步骤',
  )
  assert(
    /交互|规划模型|resolveChainStepModel/.test(bridge) && /sessionModelId: rawModelId/.test(bridge),
    'server: 规划器使用会话所选模型',
  )
  assert(
    /const dispatch =\s*state\?\.dispatch !== undefined/.test(bridge) &&
      /\.\.\.\(dispatch !== undefined \? \{ dispatch \}/.test(bridge),
    'server: legacy saveChain 保留自动分发配置',
  )

  const runner = read('web/src/lib/orchestration-chain-runner.ts')
  assert(/plan\?: ChainRunPlanStep\[\]/.test(runner), 'runner: 暴露确认计划')
  assert(/autoPlan\?: boolean/.test(runner) && /replan\?: boolean/.test(runner), 'runner: 暴露 autoPlan/replan')
  assert(/\.\.\.\(opts\?\.plan \? \{ plan: opts\.plan \}/.test(runner), 'runner: 透传计划')

  const preload = read('desktop/preload.cjs')
  assert(/orchestrationPlanChainRun:/.test(preload), 'desktop: preload 暴露 planChainRun')

  const bridgeTs = read('web/src/lib/install-desktop-bridge.ts')
  assert(/orchestrationPlanChainRun:/.test(bridgeTs), 'web: 桥接暴露 planChainRun')

  const types = read('web/src/types/desktop.d.ts')
  assert(/ChainDispatchConfig/.test(types) && /dispatch\?: ChainDispatchConfig/.test(types), 'types: 链状态声明 dispatch')
  assert(/plan\?: ChainStep\[\]/.test(types), 'types: 链状态声明 run plan')
  assert(/ChainRunPlanStep/.test(types), 'types: 计划步骤类型')

  const chainsPage = read('web/src/routes/chains.tsx')
  assert(
    /openChainPlanPreview/.test(chainsPage) || /ChainPlanDialog/.test(chainsPage),
    'ui: 计划预览弹窗（共用 store 或本地）',
  )
  assert(/DispatchModePicker/.test(chainsPage), 'ui: 固定步骤/自动分发切换')
  assert(/AgentCandidatesPicker/.test(chainsPage), 'ui: 候选 Agent 多选')
  assert(/orchestrationPlanChainRun/.test(chainsPage), 'ui: 执行前生成计划')
  const planHost = read('web/src/components/chain-plan-preview-host.tsx')
  const planDialog = read('web/src/components/chain-plan-confirm-dialog.tsx')
  assert(
    /plan: latest\.steps/.test(planHost) && /runOrchestrationChain/.test(planHost),
    'ui: 确认后才把计划交给执行入口',
  )
  assert(
    /const steps = validSteps\(addSteps, agentList\)/.test(chainsPage) &&
      /const steps = validSteps\(detailSteps, agentList\)/.test(chainsPage) &&
      !/isAuto \? \[\] : validSteps/.test(chainsPage),
    'ui: 自动分发不再清空已搭建的流程步骤',
  )
  assert(/流程步骤（模板）/.test(chainsPage), 'ui: 详情展示流程模板')
  assert(
    /逐条确认任务与能力范围/.test(planDialog) && /allConfirmed/.test(planDialog),
    'ui: 每个 Agent 任务与能力范围逐条确认后才执行',
  )
  assert(/pendingDraftPlan/.test(chainsPage), 'ui: 闲置草稿计划打开确认弹窗')
  assert(/reuseCompletedOnReplan/.test(chainsPage), 'ui: 固定链改输入可复用已通过检查点')
  assert(/label: "执行任务"/.test(chainsPage), 'ui: 未声明输入时只填「执行任务」')
  assert(
    /detailInlineTaskKey/.test(chainsPage) &&
      /onTaskValueChange/.test(chainsPage) &&
      /provided = \{ \[detailInlineTaskKey\]: task \}/.test(chainsPage),
    'ui: 详情页内联「执行任务」并直接用于执行',
  )
  assert(
    !/detailDispatchMode !== "auto"\) return null/.test(chainsPage) &&
      /const resumeExisting = hasPlan && sameInputs && resumable/.test(chainsPage),
    'ui: 固定步骤与自动分发共用执行任务和逐条确认',
  )

  const chat = read('web/src/lib/run-chain-from-chat.ts')
  assert(/orchestrationPlanChainRun/.test(chat), 'chat: 先生成执行计划')
  assert(!/autoPlan:\s*true/.test(chat), 'chat: 不绕过确认直接 autoPlan 开跑')
  assert(/openChainPlanPreview/.test(chat), 'chat: 弹出共用计划确认窗')

  const indexPage = read('web/src/routes/index.tsx')
  assert(
    /source: "chat-quick-trigger"/.test(indexPage) &&
      /orchestrationPlanChainRun/.test(indexPage) &&
      /openChainPlanPreview/.test(indexPage) &&
      !/runOrchestrationChain\(\{\s*skipConfirm: true,\s*source: "chat-quick-trigger"/.test(indexPage),
    'ui: 快捷触发弹出计划确认，不直接开跑',
  )
  assert(
    /source: "wbs-sync"/.test(indexPage) &&
      /openChainPlanPreview/.test(indexPage) &&
      !/runOrchestrationChain\(\{\s*skipConfirm: true,\s*pinnedSessionId:[\s\S]*?source: "wbs-sync"/.test(
        indexPage,
      ),
    'ui: WBS 同步弹出计划确认，不直接开跑',
  )

  const provider = read('web/src/hooks/use-orchestration-execution.tsx')
  assert(/st\?\.plan\?\.length \? st\.plan : st\?\.steps/.test(provider), 'ui: 顶栏进度优先使用本次计划')
  assert(
    /st\?\.plan\?\.length \? st\.plan : st\?\.steps/.test(indexPage),
    'ui: 聊天续跑判断优先使用本次计划',
  )

  const catalog = read('web/src/lib/agent-chain-catalog.ts')
  assert(/dispatchMode === "auto"/.test(catalog), 'chat: 未限定候选的自动分发链对所有 Agent 可见')

  // 6) 不提交改动 / 不写死具体 Agent 名称（规划器 prompt 不得内置业务 Agent）
  assert(!/candidateAgents:\s*\['[^']+'\]/.test(bridge), 'server: 不写死候选 Agent')

  if (process.exitCode) {
    console.error('\nchain-dispatch: FAILED')
  } else {
    console.log('\nchain-dispatch: PASSED')
  }
} finally {
  fs.rmSync(tempUserData, { recursive: true, force: true })
}
