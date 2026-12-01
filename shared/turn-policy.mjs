/**
 * 回合策略单源（对齐 Cursor）。
 * web/src/lib/turn-policy.ts 与 server/turn-policy.mjs 仅再导出本文件。
 *
 * Cursor 模型：
 * - Ask = 通道级硬只读（无写工具 / 不落盘）
 * - Agent = 允许改仓库，但「问句」语义仍只回答
 * - Plan = 可提改动，不自动落盘
 *
 * 语义按言语行为（问句 vs 祈使/变更），不按模型名、不按项目名硬编码。
 * 失败明确报错，禁止静默换后端。
 */

/** @typedef {'ask'|'plan'|'agent'} InteractionMode */
/** @typedef {'readonly'|'write'|'chat'} TurnIntent */
/**
 * @typedef {object} TurnPolicy
 * @property {InteractionMode} interactionMode
 * @property {TurnIntent} intent
 * @property {boolean} allowWrites
 * @property {boolean} allowTools
 * @property {boolean} forceDirectChat
 * @property {boolean} autoApplyWrites
 * @property {boolean} requireAppliedWrite
 * @property {boolean} resumePendingAgentWork
 * @property {boolean} modelDriven
 * @property {'none'|'slim-product'|'agent-full'} contextLevel
 * @property {string} systemConstraint
 */

/** 祈使 / 变更言语行为 → 需要写盘或改仓库（含「按方案执行」类，对齐 Cursor Agent 跟进） */
const MUTATION_SPEECH_ACT_RE =
  /(?:请?(?:帮我)?(?:把|将|给|对).{0,80}?(?:改成|改为|修改|更新|替换|写入|写到|写进|保存|落盘|删除|移除|重命名|移到|移动到|迁移到|增加|添加|补充)|(?:为|给).{0,60}?(?:增加|添加|新增|补充).{0,32}?(?:测试|文件|代码|函数|组件|页面|配置)|(?:请?修改|修复|重构|实现|添加|新增|创建|生成|写入|保存|更新|删除|迁移|移动|改一下|改掉|补上|接上).{0,60}?(?:文件|代码|函数|组件|页面|配置|README|测试|bug|缺陷|[\w./-]+\.[a-zA-Z0-9]+)|(?:改代码|改文件|改一下代码)|(?:写(?:一?[个份])?文件)\s*[\w./-]+\.[a-zA-Z0-9]+|(?:并写入|写到|写进|写入)\s*[\w./-]+\.[a-zA-Z0-9]+|(?:按(?:照)?|根据|依据).{0,20}(?:方案|计划|建议|优化).{0,16}(?:执行|落地|实施|改|进行(?:优化|修改|修复|重构|实现))|(?:开始|请|帮我)?(?:执行|落地|实施)(?:一下|吧)?\s*(?:优化|方案|计划|改动|P\d+)?|(?:请|帮我|去|继续)?(?:动手(?:改|做)|落盘|开改)|^(?:改|写)(?:一下|吧)?$|(?:commit|apply|patch|refactor|implement|fix|add|create|write|save|update|delete|go\s*ahead|do\s*it)\b)/i

/** 明确要求在 Agent 中运行项目命令；可能产生构建产物，但不一定需要文件编辑工具。 */
const EXECUTION_SPEECH_ACT_RE =
  /(?:运行|执行|跑)(?:一下)?(?:现有|项目|仓库|工作区|指定)?[^。；;\n]{0,32}?(?:build|test|测试|构建|脚本|命令|lint|typecheck|pytest|npm|pnpm|yarn|bun|cargo|go\s+test)/i

/**
 * 指代上轮工作的续作言语行为。它只表示“继续”的语言行为，是否真的续跑必须同时
 * 由调用方提供持久化的未完成 Agent 状态，不能单靠关键词创建或猜测任务。
 */
export function isBareContinuation(displayLine) {
  const line = String(displayLine || '').trim().replace(/[。！？.!?]+$/, '').trim()
  return /^(?:(?:请|帮我)\s*)?(?:继续|接着|恢复|往下)(?:\s*(?:执行|处理|完成|推进))?(?:\s*(?:(?:刚才|上次|原来|当前|未完成的|剩余的)?(?:任务|工作)))?$|^(?:continue|resume|proceed)(?:\s+(?:the\s+)?(?:task|work|run))?$/i.test(line)
}

const CONTINUATION_SPEECH_ACT_RE =
  /(?:^(?:请|帮我)?\s*(?:继续|接着|恢复|往下)(?:\s*(?:执行|处理|完成|推进|修改|修复|实现|优化|做|未完成|剩余|以上|前面|刚才|任务|工作|改动)|\s*$)|(?:继续|接着|恢复|往下).{0,36}(?:未完成|剩余|任务|工作|执行|处理|完成|推进|修改|修复|实现|优化|改动)|\b(?:continue|resume|proceed|carry\s+on)\b.{0,48}\b(?:task|work|implementation|changes?)\b)/i

export function isContinuationUserIntent(displayLine) {
  const s = String(displayLine || '').trim()
  if (!s || /^(?:为什么|为何|怎么|如何|是否|能否|可否|why|how|can\b)/i.test(s)) return false
  if (/^(?:继续|接着)\s*(?:说说|解释|说明|介绍|聊|回答)/.test(s)) return false
  return CONTINUATION_SPEECH_ACT_RE.test(s)
}

/**
 * 用户明确要求调用 MCP/工具（含本机 memory 服务器）。
 * 不以「怎么/如何/为什么/为何」开头，避免把用法咨询送进工具环。
 * 「请用工具…」口语与「请使用/调用工具…」同等视为显式工具回合。
 */
const EXPLICIT_TOOL_INVOCATION_RE =
  /(?:调用|使用).{0,48}(?:\bMCP\b|mcp__|工具|\bmemory\b)|(?:请)?用(?:一下)?工具|(?:\b(?:call|use|invoke)\b.{0,60}\b(?:mcp|tools?)\b)/i

export function isExplicitToolInvocation(displayLine) {
  const s = String(displayLine || '').trim()
  if (!s || /^(?:怎么|如何|为什么|为何)/.test(s)) return false
  // 「怎么用工具 / 如何使用工具」等咨询句：整句以疑问开场已排除；句中「怎么用工具」仍勿误判
  if (/(?:怎么|如何|怎样).{0,12}用(?:一下)?工具/.test(s)) return false
  return EXPLICIT_TOOL_INVOCATION_RE.test(s)
}

/** 问句 / 求解释言语行为 → 只读 */
const INTERROGATIVE_SPEECH_ACT_RE =
  /(?:[?？]|^(?:请)?(?:问|告诉我|请问|解释|说明|介绍|概述|总结|讲讲|说说|帮我看|看一下|什么是|为什么|怎么理解)|(?:是什么|做什么|干什么|怎么用|有什么用|主要做|属于什么|如何理解|能不能讲)[?？！!。.]*$)/

/** 工作区/项目指称的简短问询 → 附产品摘录（非业务名列表） */
const WORKSPACE_TOPIC_RE =
  /(?:项目|仓库|工作区|codebase|repo)\s*(?:是什么|做什么|干什么|主要|介绍|概述)|(?:告诉我|介绍|说明).{0,24}(?:项目|仓库|工作区)|^(?:本项目|当前项目|这个仓库|工作区|WEB应用|web\s*应用)$/i

/** 技术/产品只读问答（无「?」也可）→ readonly + slim 摘录 */
const TECHNICAL_QA_RE =
  /(?:架构|性能|瓶颈|依赖|模块|技术栈|目录结构|怎么用|如何用|如何运行|如何启动|怎么跑|优化建议|该怎么优化|如何优化|优化方案|合理优化|完整优化|改进方案|实施计划|给我.{0,10}方案|给出.{0,10}方案|有哪些依赖|还有哪些可以优化|怎么改比较好)/i

/**
 * 对齐 Cursor：仅当用户明确要「落到仓库的方案文档」时才开写盘。
 * 「告诉我/给我一个优化方案」等咨询句 → 只聊（Ask 同构），不强制写 md、不弹落盘失败横幅。
 */
const PLAN_DOCUMENT_SPEECH_ACT_RE =
  /(?:方案文档|写一份?.{0,12}(?:优化|改进)?方案|把方案写[到入].{0,32}|保存(?:为|成|到).{0,20}(?:方案|计划|\.md)|落到?\s*docs\/|制定.{0,10}方案文档|(?:create|write)\s+(?:a\s+)?(?:plan|optimization)(?:\s+file|\s+doc|\.md)?|(?:write|save).{0,24}\bplan\b.{0,16}(?:file|markdown|\.md|docs))/i

/**
 * @param {string} displayLine
 */
export function shouldInjectProjectBootstrap(displayLine) {
  const s = String(displayLine || '').trim()
  if (!s || s.length > 160) return false
  return WORKSPACE_TOPIC_RE.test(s) || TECHNICAL_QA_RE.test(s)
}

/**
 * @param {string} displayLine
 */
export function isPlanDocumentRequest(displayLine) {
  return PLAN_DOCUMENT_SPEECH_ACT_RE.test(String(displayLine || '').trim())
}

/**
 * 由本轮用户话术生成方案 Markdown 相对路径（非硬编码固定文件名）。
 * 供 Plan/方案文档约束与 UI 识别；禁止缺 path 时静默猜其它 docs/*.md。
 * @param {string} displayLine
 * @returns {string} e.g. docs/优化方案.md
 */
export function suggestPlanDocumentRelPath(displayLine) {
  const s = String(displayLine || '').trim()
  let slug = s
    .replace(/(?:请|帮我|给我|给出|写一份?|制定|根据以上|一个|一份|完整|合理)/g, '')
    .replace(/[^\u4e00-\u9fffA-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 48)
  if (!slug || slug.length < 2) slug = 'plan'
  if (!/\.md$/i.test(slug)) slug = `${slug}.md`
  return `docs/${slug}`
}

/**
 * @param {string} displayLine
 */
export function isReadOnlyUserIntent(displayLine) {
  return classifyTurnIntent(displayLine) === 'readonly'
}

/**
 * @param {string} displayLine
 * @returns {TurnIntent}
 */
export function classifyTurnIntent(displayLine) {
  const s = String(displayLine || '').trim()
  if (!s) return 'chat'
  const mutationProbe = s.replace(
    /(?:不要|禁止|无需|不需要).{0,32}?(?:修改|改动|写入|删除|移除|创建|新增).{0,32}?(?:[，。；;]|$)/g,
    '',
  )
  // 变更言语优先于问句（「改成什么？」这类仍可能是变更）
  if (
    MUTATION_SPEECH_ACT_RE.test(mutationProbe) ||
    EXECUTION_SPEECH_ACT_RE.test(mutationProbe)
  ) return 'write'
  if (
    INTERROGATIVE_SPEECH_ACT_RE.test(s) ||
    shouldInjectProjectBootstrap(s) ||
    TECHNICAL_QA_RE.test(s)
  ) {
    return 'readonly'
  }
  return 'chat'
}

/**
 * @param {{
 *   displayLine: string
 *   interactionMode: InteractionMode
 *   isGeneralTurn?: boolean
 *   isNamedAgent?: boolean
 *   hasPendingAgentWork?: boolean
 *   semanticIntent?: TurnIntent
 *   semanticContinuation?: boolean
 *   semanticToolInvocation?: boolean
 *   modelDriven?: boolean
 * }} input
 * @returns {TurnPolicy}
 */
export function resolveTurnPolicy(input) {
  const interactionMode = input.interactionMode || 'ask'
  const line = String(input.displayLine || '')
  const modelDriven = input.modelDriven === true
  const semanticIntent = ['readonly', 'write', 'chat'].includes(input.semanticIntent)
    ? input.semanticIntent
    : null
  const resumePendingAgentWork =
    Boolean(input.hasPendingAgentWork) &&
    (input.semanticContinuation === true ||
      (input.semanticContinuation == null && isContinuationUserIntent(line)))
  const intent = resumePendingAgentWork
    ? input.pendingAgentIntent || 'write'
    : semanticIntent || classifyTurnIntent(line)
  const isGeneral = Boolean(input.isGeneralTurn) || !input.isNamedAgent
  const explicitToolCall =
    input.semanticToolInvocation === true ||
    (input.semanticToolInvocation == null && isExplicitToolInvocation(line))
  const explicitPlanDoc = isPlanDocumentRequest(line)
  // 咨询类优先只读；显式「写一份方案/落到 docs」仍可开方案文档写盘
  const advisoryAsk =
    !explicitPlanDoc &&
    (intent === 'readonly' ||
      INTERROGATIVE_SPEECH_ACT_RE.test(line) ||
      TECHNICAL_QA_RE.test(line))
  const planArtifact =
    explicitPlanDoc &&
    (interactionMode === 'plan' || interactionMode === 'agent') &&
    intent !== 'write'
  const mutationProbe = line.replace(
    /(?:不要|禁止|无需|不需要).{0,32}?(?:修改|改动|写入|删除|移除|创建|新增).{0,32}?(?:[，。；;]|$)/g,
    '',
  )
  const requireAppliedWrite =
    (resumePendingAgentWork && intent === 'write' && input.pendingAgentRequiresWrite !== false) ||
    (intent === 'write' && MUTATION_SPEECH_ACT_RE.test(mutationProbe))

  // 不问改就不写：变更言语 或 显式方案文档；Ask / 咨询禁写
  const allowWrites = modelDriven
    ? (interactionMode === 'agent' && (intent === 'write' || planArtifact)) ||
      (interactionMode === 'plan' && (intent !== 'readonly' || planArtifact))
    : (intent === 'write' || planArtifact) &&
      (interactionMode === 'agent' || interactionMode === 'plan')
  const autoApplyWrites = allowWrites && interactionMode === 'agent'
  const readOnly = !allowWrites

  // Ask 可以显式调用只读工具；写权限仍由模式和意图决定。
  const forceDirectChat = modelDriven
    ? false
    : (interactionMode === 'ask' && !explicitToolCall) ||
      (!allowWrites &&
        !explicitToolCall &&
        (intent === 'readonly' || (isGeneral && intent !== 'write')))
  const allowTools = modelDriven
    ? true
    : !forceDirectChat &&
      (explicitToolCall || interactionMode === 'agent' || interactionMode === 'plan' || Boolean(input.isNamedAgent))

  /** @type {TurnPolicy['contextLevel']} */
  let contextLevel = 'none'
  if (modelDriven || resumePendingAgentWork || (input.isNamedAgent && allowWrites)) contextLevel = 'agent-full'
  else if (
    shouldInjectProjectBootstrap(input.displayLine) ||
    intent === 'readonly' ||
    planArtifact ||
    advisoryAsk
  ) {
    contextLevel = 'slim-product'
  }

  let systemConstraint = ''
  if (modelDriven && resumePendingAgentWork && interactionMode === 'agent') {
    systemConstraint =
      '【模型主导·续作】结合完整会话与【上轮 Agent】状态理解用户当前目标。' +
      '若用户在继续上轮工作，从未完成项继续；若用户已转向新任务，以新任务为准，不得被旧 Todo 劫持。' +
      '需要修改时完成全部相关文件并验证；只在用户要说明时直接回答。禁止按关键词替用户决定目标。'
  } else if (modelDriven && interactionMode === 'agent' && readOnly) {
    systemConstraint =
      '【模型主导·只读评估】结合完整会话和工作区证据回答当前问题。' +
      '可搜索和读取真实文件。按问题需要给出发现和对应路径，区分已核实的事实与建议；本轮没有工作区写入权限。'
  } else if (modelDriven && interactionMode === 'agent') {
    systemConstraint =
      '【模型主导·Agent】直接根据完整会话、当前输入、项目规则和真实工作区理解用户最终目标，' +
      '禁止把单句关键词或预分类标签当作用户意图。可直接回答，也可自行搜索、读取、编辑和运行命令。' +
      '只有用户语义上要求实施、修复、创建、删除、运行或继续任务时才执行相应操作；' +
      '若用户只是在询问、解释或评估，只回答或读取证据，禁止修改文件。' +
      '存在多项交付时先建立 Todo，全部完成并验证后再结束。'
  } else if (modelDriven && interactionMode === 'plan') {
    systemConstraint =
      '【模型主导·Plan】结合完整会话理解目标，主动搜索和读取工作区，必要时提出最少的关键澄清，' +
      '然后给出可审阅的实施计划。Plan 阶段不得改业务源码或执行破坏性命令；用户 Build/切换 Agent 后再实施。' +
      '禁止按关键词套固定方案，计划必须引用真实仓库证据。'
  } else if (modelDriven && interactionMode === 'ask') {
    systemConstraint =
      '【模型主导·Ask】结合完整会话理解用户真正的问题；可自行搜索、读取文件和查看只读状态以取得证据，' +
      '但禁止修改、创建、删除或移动文件，也禁止执行会改变工作区的命令。' +
      '直接回答当前问题，禁止按关键词套模板。'
  } else if (planArtifact) {
    const suggestedPath = suggestPlanDocumentRelPath(input.displayLine)
    systemConstraint =
      '【回合策略·方案文档】对齐 Cursor Plan：优先用 write_file 将完整方案写入工作区 Markdown；' +
      '无 tools 时必须用 ```workspace-write' +
      `（仅 JSON：{"path":"${suggestedPath}","content":"..."}；若用户已指定其它 .md 路径则用用户路径。` +
      '禁止硬编码固定文件名如 optimization-plan.md、禁止 YAML path:/content:、禁止缺 path 时另猜无关 docs/*.md）。' +
      '只写方案/计划文档，禁止改业务源码与配置（除非用户明确要求执行/落代码）。' +
      'content 内若含代码示例，用缩进或单行反引号，避免在 content 里再套 ``` 围栏。' +
      '聊天可附短摘要；勿宣称已落盘（由应用落盘/Accept）；落盘后底栏可 Open/Build。'
  } else if (readOnly && allowTools) {
    systemConstraint =
      '【回合策略·只读工具】用户明确要求调用工具。可调用已启用的 MCP/只读工具并依据返回作答。' +
      '禁止 write_file、search_replace、```workspace-write``` 与任何落盘。' +
      '无工具返回不得编造调用结果。'
  } else if (readOnly) {
    systemConstraint =
      '【回合策略·只读】用户在提问/求解释。只用自然语言回答。' +
      '禁止工具写盘、禁止 ```workspace-write``` / ```diff``` / path+content JSON、禁止创建或改写仓库文件。' +
      '对齐 Cursor Ask：先 1 句结论，再扁平 1. 2. 3. 编号（最多 6 条、每条一两句，可含已见路径）。' +
      '若问「做什么/是什么」可简述产品；若问「怎么优化/如何改进/怎么用/还有哪些可以优化」，按上式短答。' +
      '禁止 ## 1/## 2 分节、禁止 - **加粗小标题**： 嵌套、禁止长开场与「三个维度」百科体、禁止 LaTeX、禁止编造未读路径。' +
      '禁止文末推销下一步、征求确认或要求用户切模式。'
  } else if (resumePendingAgentWork && interactionMode === 'agent') {
    systemConstraint =
      '【回合策略·续作】当前请求已匹配到会话中持久化的未完成 Agent 状态。' +
      '必须依据【上轮 Agent】中的进行中/待处理项继续执行，不得重新猜测任务、不得转为直聊或要求用户手动操作。' +
      '先核对上轮已写文件与当前磁盘，再从进行中项继续；完成后更新 todo_write 并执行真实验证。' +
      '若工作区已被外部修改导致无法安全续作，明确报告冲突并停止写入，禁止覆盖或伪造完成。'
  } else if (
    intent === 'write' &&
    interactionMode === 'agent' &&
    !requireAppliedWrite
  ) {
    systemConstraint =
      '【回合策略·命令执行】用户要求运行项目现有命令。先读取 package.json/项目配置，再用 run_command 或 run_tests 执行并依据真实输出作答。' +
      '用户未要求修改源码；禁止 write_file/search_replace。命令生成的正常构建产物不算源码修改。' +
      '失败时报告真实命令与错误，禁止假报成功。'
  } else if (intent === 'write' && interactionMode === 'agent') {
    systemConstraint =
      '【回合策略·变更】用户要求修改工作区。优先用 search_replace / write_file 工具改盘；' +
      '仅当无 tools 时才用 ```workspace-write```（仅 JSON path+content|contents）。' +
      '只改与请求相关的文件，禁止无关整库重写；勿宣称已落盘（由应用落盘）。' +
      'workspace-write 正文必须是 JSON 对象：须含显式 path，禁止 path:/content: YAML、禁止缺 path 瞎猜、禁止硬编码默认文件名、禁止格式错误时静默兜底。' +
      '【写盘内容·Cursor】先读同目录与入口再写；贴合仓库已有框架/路由/import；优先局部改；' +
      '禁止模块头教学式适配示例、双框架百科、未请求的冗长 docstring/注释墙；禁止代码内静默兜底假成功；禁止整文件注水重写。' +
      '收尾对齐 Cursor 执行反馈：Explored/Edit/Bash 过程由界面展示；正文仅 1～3 句说明改了什么。禁止「是否需你接入」表、禁止「接入点 / 需要你确认后再落 / TODO(接入点) / 未验证声明」整节、禁止「改动清单」与实写文件对不上、禁止【工作区已写入】、禁止「已完成 N 处改动」、禁止「下一步 / P2 / 建议继续」推销。读不到的文件不要列待办。'
  } else if (interactionMode === 'plan') {
    const planPathHint = suggestPlanDocumentRelPath(input.displayLine || '方案')
    systemConstraint =
      '【回合策略·Plan】对齐 Cursor：优先用 write_file / search_replace 工具提出方案与改动（暂存待 Accept）；' +
      '仅当当前模型无 tools 时才用 ```workspace-write```（仅 JSON path+content|contents）。勿宣称已落盘；用户 Accept/Build 后才写入。' +
      `方案 Markdown 默认 path 建议「${planPathHint}」（用户已指定其它 .md 则用用户路径）；落盘后底栏可 Open/Build。` +
      '【写盘内容·Cursor】贴合仓库已有风格；禁止教学式适配示例与整文件注水。'
  } else if (interactionMode === 'agent') {
    systemConstraint =
      '【回合策略·Agent】仅当用户本轮明确要求改文件/修代码时才写盘；纯说明与问答禁止输出写盘块。' +
      '有 tools 时优先 search_replace/write_file；围栏 ```workspace-write``` 仅作无 tools/fragile 回退。'
  }

  return {
    interactionMode,
    intent,
    allowWrites,
    allowTools,
    forceDirectChat,
    autoApplyWrites,
    requireAppliedWrite,
    resumePendingAgentWork,
    modelDriven,
    contextLevel,
    systemConstraint,
  }
}

/**
 * Cursor 对齐的落盘档位：
 * - ask：禁止写盘
 * - plan：可暂存待 Accept，不自动落盘
 * - agent：可立即落盘
 * @param {{ allowWrites?: boolean, autoApplyWrites?: boolean, interactionMode?: string } | null | undefined} policy
 * @returns {'ask' | 'plan' | 'agent'}
 */
export function effectiveWriteMode(policy) {
  const p = policy && typeof policy === 'object' ? policy : {}
  if (p.allowWrites === false) return 'ask'
  if (p.autoApplyWrites === false) return 'plan'
  const m = String(p.interactionMode || '').toLowerCase()
  if (m === 'ask') return 'ask'
  if (m === 'plan' || m === 'propose' || m === 'manual') return 'plan'
  if (p.allowWrites === true && p.autoApplyWrites === true) return 'agent'
  if (m === 'agent') return 'agent'
  return 'ask'
}

/** CLI --permission-mode：仅 agent 档用 acceptEdits */
export function cliPermissionModeFromWriteMode(writeMode) {
  return writeMode === 'agent' ? 'acceptEdits' : 'plan'
}
