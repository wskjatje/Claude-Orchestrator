import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { shouldUseUnifiedAgentLoop } from '../shared/agent-execution-route.mjs'
import { resolveTurnPolicy } from '../server/turn-policy.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const generalAgentWrite = resolveTurnPolicy({
  displayLine: '执行全部已确认优化并验证',
  interactionMode: 'agent',
  isGeneralTurn: true,
  isNamedAgent: false,
})
assert.equal(generalAgentWrite.allowTools, true)
assert.equal(generalAgentWrite.forceDirectChat, false)
assert.equal(
  shouldUseUnifiedAgentLoop(generalAgentWrite),
  true,
  '通用 Agent 多项写任务必须进入 Host 工具闭环',
)

const generalPlanWrite = resolveTurnPolicy({
  displayLine: '写一份完整优化方案',
  interactionMode: 'plan',
  isGeneralTurn: true,
  isNamedAgent: false,
})
assert.equal(
  shouldUseUnifiedAgentLoop(generalPlanWrite),
  true,
  '通用 Plan 工具任务也应使用 Host 闭环，但保持待 Accept 语义',
)

const directQuestion = resolveTurnPolicy({
  displayLine: '这个项目是做什么的？',
  interactionMode: 'agent',
  isGeneralTurn: true,
  isNamedAgent: false,
})
assert.equal(
  shouldUseUnifiedAgentLoop(directQuestion),
  false,
  '普通问答仍保持直聊，不误进工具环',
)

const modelDrivenQuestion = resolveTurnPolicy({
  displayLine: '这个项目是做什么的？',
  interactionMode: 'agent',
  isGeneralTurn: true,
  isNamedAgent: false,
  modelDriven: true,
})
assert.equal(modelDrivenQuestion.modelDriven, true)
assert.equal(modelDrivenQuestion.allowWrites, false, '明确的项目评估可以读取证据，不能写入文件')
assert.equal(modelDrivenQuestion.allowTools, true)
assert.equal(modelDrivenQuestion.forceDirectChat, false)
assert.equal(
  shouldUseUnifiedAgentLoop(modelDrivenQuestion),
  true,
  '模型主导模式下普通问答也进入同一 Agent，由主模型决定直接回答或读取证据',
)

const modelDrivenAsk = resolveTurnPolicy({
  displayLine: '修改 README.md',
  interactionMode: 'ask',
  isGeneralTurn: true,
  modelDriven: true,
})
assert.equal(modelDrivenAsk.allowWrites, false, 'Ask 的只读权限边界不受用户措辞影响')
assert.equal(modelDrivenAsk.allowTools, true, 'Ask 可使用只读工具取得真实证据')
assert.equal(modelDrivenAsk.forceDirectChat, false)

const askWrite = resolveTurnPolicy({
  displayLine: '修改 README.md',
  interactionMode: 'ask',
  isGeneralTurn: true,
  isNamedAgent: false,
})
assert.equal(shouldUseUnifiedAgentLoop(askWrite), false, 'Ask 始终不得进入写工具环')

const persistedResume = resolveTurnPolicy({
  displayLine: '继续未完成的任务',
  interactionMode: 'agent',
  isGeneralTurn: true,
  isNamedAgent: false,
  hasPendingAgentWork: true,
})
assert.equal(persistedResume.resumePendingAgentWork, true)
assert.equal(
  shouldUseUnifiedAgentLoop(persistedResume),
  true,
  '通用 Agent 必须依据持久化未完成状态进入 Host 续跑，不能误走直聊',
)

assert.equal(
  shouldUseUnifiedAgentLoop({
    interactionMode: 'future-mode',
    allowTools: true,
    forceDirectChat: false,
  }),
  true,
  '新增交互模式无需修改路由硬编码',
)

const sendSource = fs.readFileSync(path.join(root, 'web/src/hooks/use-chat-send.ts'), 'utf8')
assert.match(
  sendSource,
  /const wantsUnifiedAgentLoop = shouldUseUnifiedAgentLoop\(turnPolicy\)/,
  '发送入口必须使用策略路由单源',
)
assert.doesNotMatch(
  sendSource,
  /const wantsUnifiedAgentLoop\s*=\s*isAgentMode\s*&&/,
  '禁止再用具名 Agent 状态卡住 Host 路由',
)
assert.match(
  sendSource,
  /if \(!api\.hostAgentPrompt\)/,
  'Host 不可用时工具回合必须明确失败',
)
assert.doesNotMatch(
  sendSource,
  /!api\.hostAgentPrompt\s*&&\s*!?\(mode === ["']local-mcp["'] && api\.localOrchestrationPrompt\)/,
  '禁止 Host 不可用时回落到本地编排',
)
assert.match(
  sendSource,
  /hasPendingAgentWork\(lastWork\?\.meta/,
  '发送入口必须把持久化未完成状态交给回合策略',
)
assert.match(
  sendSource,
  /api\s*\.\s*hostAgentClassifyIntent\?\.\(\{/,
  '自然语言应交给所选模型判断，只在结构化方案操作时跳过分类',
)
assert.match(
  sendSource,
  /selectedModel: selectedRaw/,
  '手选模型继续由原模型解析器固定',
)
assert.match(
  sendSource,
  /modelDriven:\s*!plainAsk/,
  'Agent 和有显式工具请求的 Ask 继续使用模型语义，普通 Ask 直聊',
)
assert.match(
  sendSource,
  /model:\s*resolvedExec\.modelId/,
  '语义识别必须使用本轮当前模型，禁止硬编码专用模型',
)
assert.match(
  sendSource,
  /semanticContinuation:\s*continuesRun/,
  '模型识别出的续作仍须进入持久化状态校验',
)
const hostSource = fs.readFileSync(path.join(root, 'server/host-agent-loop.mjs'), 'utf8')
assert.match(
  hostSource,
  /let forceToolsNext = requireAppliedWrite \|\| resumingPendingWork/,
  '普通回合必须使用 tool_choice=auto，禁止 Agent/Plan 首轮无条件强制工具',
)
assert.doesNotMatch(
  hostSource,
  /toolTrace\.length === 0 \|\|/,
  '主模型直接回答时允许零工具收尾，禁止二次强迫执行',
)
assert.doesNotMatch(
  hostSource,
  /默认 memory:\/\/|memory\s*还是\s*Redis|flask db init\/migrate/i,
  '执行催促不得写死与当前项目无关的技术选型',
)
assert.match(
  hostSource,
  /bloated &&[\s\S]{0,180}\(writtenPaths\.size > 0 \|\| toolTrace\.length > 0\)/,
  '执行结果整形只能作用于真实工具/写入回合，禁止覆盖普通对话答案',
)
assert.match(
  hostSource,
  /const ASK_BLOCKED_TOOLS = new Set\(\[[\s\S]{0,300}HOST_MUTATION_TOOLS/,
  'Ask 必须在协议层移除写入工具，而不是只靠提示词',
)
assert.match(
  hostSource,
  /用户文本可能来自中文语音听写/,
  '语义路由必须显式处理听写错词、漏词与口语倒装',
)
assert.match(
  hostSource,
  /上文因一个明确前置条件而暂停/,
  '解除上轮阻塞条件应按上下文识别为续作',
)
assert.match(
  hostSource,
  /具备某种新行为、新能力或改变现有行为/,
  '复合问句中的产品能力要求必须按完整语义识别为待执行任务',
)
assert.doesNotMatch(
  hostSource,
  /清单\s*ollama/i,
  '禁止把用户历史中的具体听写错句写成生产特判',
)
assert.match(
  hostSource,
  /opts\.disableTools \? \{\} : \{\s*tools: activeTools,\s*tool_choice: toolChoice,/,
  '云端语义识别请求必须从协议层移除 tools/tool_choice，不能依赖供应商容错',
)
const nativeToolAdapterSource = fs.readFileSync(path.join(root, 'server/model-tool-adapters.cjs'), 'utf8')
assert.match(
  nativeToolAdapterSource,
  /\.\.\.\(toolDefs\.length \? \{[\s\S]{0,500}tool_choice:/,
  'Anthropic 无工具请求必须省略 tools/tool_choice',
)
assert.match(
  nativeToolAdapterSource,
  /\.\.\.\(tools\.length \? \{[\s\S]{0,500}toolConfig:/,
  'Gemini 无工具请求必须省略 tools/toolConfig',
)
assert.match(
  sendSource,
  /if \(turnPolicy\.resumePendingAgentWork\)/,
  '只有真实续作回合才注入上轮 Agent 状态，禁止污染普通新任务',
)
assert.match(
  sendSource,
  /latestAgentWork\(turnHistory\)/,
  '续作必须读取最近失败回合的持久化状态',
)
assert.match(
  sendSource,
  /includeCrossAgentContext:\s*isAgentMode && !turnPolicy\.resumePendingAgentWork/,
  '普通聊天与续作不得灌入无关角色的跨 Agent 历史',
)
assert.match(
  sendSource,
  /pendingAgentTurn\?\.todos \|\| \[\]/,
  '续作再次失败时必须保留原 Todo，不能把任务状态清空',
)

console.log('check-general-agent-route: ok')
