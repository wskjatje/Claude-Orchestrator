/** 任务链运行输入字段（schema 由每条链自行声明，不在代码里写死业务字段） */
export type ChainInputField = {
  key: string;
  label: string;
  required: boolean;
  default: string;
};

/** 自动分发配置：候选 Agent 与步数上限由链自己声明，代码不预设具体 Agent */
export type ChainDispatchConfig = {
  mode: "auto" | "fixed";
  candidateAgents?: string[];
  maxSteps?: number;
};

export type ChainStep = {
  agentName?: string;
  taskId?: string;
  instruction?: string;
  skills?: string[];
  mcps?: string[];
  depends_on?: string[];
  execution?: {
    status: "passed" | "failed";
    evidence: string;
    artifacts: string[];
    phase?: "acceptance";
    stopReason?: string;
  };
};

export type OrchestrationState = {
  steps?: ChainStep[];
  currentIndex?: number;
  runSessionId?: string;
  runWorkspace?: string;
  /** 步骤 instruction 中的 {key} 在执行时替换为本次输入值 */
  inputSchema?: ChainInputField[];
  /** 本次执行实际使用的输入（服务端持久化于活跃链，便于继续执行） */
  runInputs?: Record<string, string>;
  /** 自动分发模式；固定步骤链无此字段 */
  dispatch?: ChainDispatchConfig;
  /** 本次 run 的执行计划（仅自动分发链；不写回链定义） */
  plan?: ChainStep[];
  status?: string;
};

/** 计划预览中的有效能力快照（服务端解析，存在性已校验） */
export type ChainStepCapability = {
  skills?: Array<{ stem: string; displayName?: string; path?: string; source?: string }>;
  missingSkills?: string[];
  mcps?: Array<{ id: string; enabled?: boolean }>;
  missingMcps?: string[];
};

/** 生成/确认执行计划时的步骤形态（服务端会补齐 taskId/skills） */
export type ChainRunPlanStep = {
  agentName: string;
  taskId?: string;
  instruction: string;
  skills?: string[];
  mcps?: string[];
  depends_on?: string[];
  /** 规划/执行模型（planChainRun 预览时填充） */
  model?: string | null;
  /** 有效 Skill / MCP（服务端统一解析） */
  capability?: ChainStepCapability;
  /** 续跑/单步重跑时保留或清空检查点 */
  execution?: {
    status: "passed" | "failed";
    evidence?: string;
    artifacts?: string[];
    phase?: string;
    stopReason?: string;
  };
  runRequestId?: string;
  acceptanceRequestId?: string;
};

/** 用户手动创建的任务链摘要（.claudecode/orchestration/chains/） */
export type SavedChainSummary = {
  id: string;
  name: string;
  description: string;
  category: "single" | "pipeline" | "custom";
  enabled: boolean;
  templateId: string | null;
  /** 内置通用官方链（id 以 official- 开头） */
  official?: boolean;
  /** 固定链：步骤涉及的 Agent stem；自动分发链：候选 Agent stem */
  agentStems?: string[];
  stepCount: number;
  /** 固定步骤 / 按输入自动分发 */
  dispatchMode?: "fixed" | "auto";
  /** 自动分发链的步数上限 */
  maxSteps?: number;
  status: string;
  currentIndex: number;
  createdAt: string | null;
  updatedAt: string | null;
};

export type SavedChainDetail = SavedChainSummary & {
  state: OrchestrationState & { steps: NonNullable<OrchestrationState["steps"]> };
};

export type CloudProviderSummary = {
  id: string;
  name: string;
  isCurrent: boolean;
  baseUrl: string;
  models: string[];
  hasApiKey: boolean;
  apiKeyPreview: string;
  websiteUrl?: string;
  notes?: string;
  source?: string;
  inputPrice?: number;
  outputPrice?: number;
  currency?: string;
};

/** @deprecated 使用 CloudProviderSummary */
export type CcSwitchProviderSummary = CloudProviderSummary;

export type ModelCatalogPools = {
  cloudModels: string[];
  localModels: string[];
};

/** 与主进程 `workspace:listPanelTree` 返回的 `tree` 节点一致（侧栏文件树） */
export type WorkspacePanelTreeNode = {
  name: string;
  type: "file" | "dir";
  ext?: string;
  children?: WorkspacePanelTreeNode[];
};

/** 与会话 JSON（sanitizeChatMessage）对齐的单条消息 */
export type UsageStatsSummary = {
  msgUser: number;
  msgAssistant: number;
  sessionsInRange: number;
  promptTok: number;
  completionTok: number;
  totalTok: number;
  apiTurns: number;
  errors: number;
  latencySumMs: number;
  latencySamples: number;
  workspaceWriteHints: number;
  throughputTokPerSec: number | null;
  avgTokPerMsg: number | null;
  errRate: number;
  topModel: string;
  modelCounts: Record<string, number>;
  /** 云端 API 回合（会话落库 + CLI 合并前） */
  cloudTurns?: number;
  localTurns?: number;
  cloudPromptTok?: number;
  cloudCompletionTok?: number;
  localPromptTok?: number;
  localCompletionTok?: number;
  cloudTotalTok?: number;
  localTotalTok?: number;
  /** 按模型的云端费用/Token/回合明细 */
  perModel?: Record<
    string,
    {
      cloudCostUsd: number;
      cloudTotalTok: number;
      cloudTurns: number;
      /** 该模型单价配置的原始币种（缺省为 USD） */
      currency?: string;
    }
  >;
  /** 会话消息按单价表估算的云端费用 */
  sessionCloudCostUsd?: number;
  /** CLI ~/.claude/projects jsonl 估算云端费用 */
  cliCostUsd?: number;
  /** 合并后的云端费用（cli + session） */
  cloudCostUsd?: number;
  cloudCostFormatted?: string;
  localCostUsd?: number;
  localCostFormatted?: string;
};

export type ChatHistoryMsg = {
  role: "user" | "assistant";
  content: string;
  ts?: number;
  /** Host Agent 持久化运行标识；页面重载后据此恢复真实终态。 */
  agentRequestId?: string;
  /** Ollama OpenAI 兼容接口返回的 usage（assistant 且模型上报时才有） */
  usage?: import("@/lib/turn-usage").TurnUsage & {
    /** 冻结的云端费用（USD），根据写入时的单价计算 */
    costUsd?: number;
  };
  /** 本轮请求耗时（毫秒），仅 assistant */
  latencyMs?: number;
  /** Ollama/API 失败写入助手气泡时为 true */
  requestError?: boolean;
  /** 硬失败详情（横幅）；有正文时不得用此字段替换 content */
  requestErrorDetail?: string;
  /** 计费来源：云端 API 或本地 Ollama */
  billingSource?: "cloud" | "local";
  /** 本条助手消息使用的模型（用于费用估算） */
  modelId?: string;
  attachments?: {
    kind: "image";
    name?: string;
    mime?: string;
    dataUrl: string;
  }[];
};

/** 项目库中 Agent 当日执行顺序与状态 */
export type AgentExecRegistryEntry = {
  stem: string;
  order: number;
  status: "working" | "idle";
  lastExecAt: string | null;
  startedAt: string | null;
  execCount: number;
};

/** 与主进程 sanitizeScheduledTask 对齐 */
export type ScheduledTask = {
  id: string;
  name: string;
  enabled: boolean;
  scheduleType: "daily" | "interval";
  intervalMinutes: number;
  dailyTime: string;
  action: "toast" | "log" | "reportAppend";
  payload: string;
  chatSessionId: string;
  /** 上次执行时间（毫秒时间戳） */
  lastRunAt?: number | null;
  /** 上次执行错误（空表示成功） */
  lastRunError?: string;
};

/**
 * 与 `coding-assistant-desktop/preload.js` 中 `contextBridge.exposeInMainWorld('desktop', …)` 对齐
 */
export type GraphifyNodeStatus = "completed" | "in-progress" | "pending" | "optimizable";
export type GraphifyNodeKind = "directory" | "file" | "class" | "callable" | "symbol" | "external";

export type GraphifyPreviewRequest = {
  variant: "graph" | "status";
  status?: GraphifyNodeStatus;
  version?: string;
  nodeId?: string;
  focusId?: string;
  scopeId?: string;
  query?: string;
};

export type GraphifyGraphNode = {
  id: string;
  label: string;
  chineseLabel?: string;
  kind: GraphifyNodeKind;
  file?: string;
  path?: string;
  line?: number;
  description?: string;
  status?: GraphifyNodeStatus;
  count?: number;
  linked?: boolean;
  statusCounts?: Partial<Record<GraphifyNodeStatus, number>>;
};

type GraphifyRelationCount = {
  direction: "outgoing" | "incoming" | "internal";
  relation: string;
  count: number;
};

export type GraphifyNodeDetail = {
  node: GraphifyGraphNode;
  kinds: Partial<Record<GraphifyNodeKind, number>>;
  counts: GraphifyRelationCount[];
  relations: (GraphifyRelationCount & {
    target: GraphifyGraphNode;
    confidence?: "EXTRACTED" | "INFERRED" | "AMBIGUOUS";
  })[];
  relationTotal: number;
  internal: number;
  examples: GraphifyGraphNode[];
  signature?: string;
  documentation?: string;
  contract?: { name: string; value: string }[];
};

export type GraphifyPreviewGraph = {
  nodes: GraphifyGraphNode[];
  edges: { id: string; from: string; to: string; count: number }[];
  totalNodes: number;
  totalEdges: number;
  nodeCount: number;
  scope?: GraphifyGraphNode | null;
  focusId?: string;
  edgeLimitReached: boolean;
  grouped: boolean;
};

export type DesktopApi = {
  getWorkspace: () => Promise<string | null>;
  chooseWorkspace: (manualPath?: string) => Promise<string | null>;
  getWorkspaceHistory: () => Promise<{
    version: number;
    entries: { path: string; openedAt: number }[];
  }>;
  removeWorkspaceHistoryEntry: (
    path: string,
  ) => Promise<{ version: number; entries: { path: string; openedAt: number }[] }>;
  clearWorkspaceHistory: () => Promise<{
    version: number;
    entries: { path: string; openedAt: number }[];
  }>;
  /** 系统原生文件选择（Electron）；浏览器预览请用隐藏 input[type=file] */
  chooseReferenceFiles: (opts?: {
    multiple?: boolean;
    onlyImages?: boolean;
    title?: string;
  }) => Promise<{ canceled: boolean; filePaths: string[] }>;
  /** 读取本机绝对路径文本文件（附件注入） */
  readReferenceTextFiles?: (filePaths: string[]) => Promise<{
    ok: boolean;
    items?: { path: string; name: string; content: string }[];
    errors?: string[];
  }>;
  clearWorkspace: () => Promise<null>;
  workspaceApplyWriteFence: (
    items: unknown,
    expectedWorkspace?: string,
  ) => Promise<{
    ok: boolean;
    error?: string;
    written?: string[];
    errors?: string[];
    conflict?: boolean;
    missing?: boolean;
    /** 写前/写后（Undo / Diff 卡） */
    patches?: {
      path: string;
      before?: string;
      after?: string;
      checkpointBefore?: string;
      version?: string;
      previousVersion?: string;
      beforeTruncated?: boolean;
      afterTruncated?: boolean;
      isNewFile?: boolean;
      operation?: "create" | "edit" | "delete" | "move";
      undoPaths?: string[];
    }[];
  }>;
  /** 解析助手全文；默认不落盘（deferred）。须 applyWrites:true 才写盘（用户 Accept / 主动 ingest） */
  workspaceIngestFromAssistantText?: (payload: {
    text: string;
    agentName?: string;
    taskId?: string;
    /** Plan/Accept：显式 true 才落盘；仅认 ```workspace-write``` JSON */
    applyWrites?: boolean;
  }) => Promise<{
    ok: boolean;
    error?: string;
    written?: string[];
    errors?: string[];
    displayText?: string;
    deferred?: boolean;
    pendingCount?: number;
    missingWriteFence?: boolean;
  }>;
  /** 扫描多条助手回复，仅合并合法 ```workspace-write``` JSON 后批量落盘 */
  workspaceBulkIngestFromHistory?: (payload: { texts: string[]; agentName?: string }) => Promise<{
    ok: boolean;
    error?: string;
    written?: string[];
    errors?: string[];
    displayText?: string;
    scanned?: number;
    missingPaths?: string[];
  }>;
  workspaceStartPreview?: (payload: {
    hint?: string;
    preferStatic?: boolean;
    preferPython?: boolean;
    entryRel?: string;
  }) => Promise<{
    ok: boolean;
    error?: string;
    url?: string | null;
    kind?: string | null;
    label?: string | null;
    entryRel?: string | null;
    command?: string | null;
    port?: number | null;
    guide?: string | null;
    /** 服务已响应 HTTP 但没有页面（纯接口服务）：url 为 null，不得打开 base */
    listening?: boolean;
    baseUrl?: string | null;
    /** 启动命令因端口占用退出，复用了该端口上已在运行的实例 */
    reusedPort?: number | null;
    plan?: Record<string, unknown>;
  }>;
  /** 为本机预览地址挑选可真正打开的入口（根路径 404 时回退 /docs、健康检查等） */
  workspacePickLandingUrl?: (payload: { url: string }) => Promise<{
    ok: boolean;
    url?: string;
    status?: number;
    /** /docs、/redoc 的 Swagger 资源（cdn.jsdelivr.net）是否可达；false 时页面会空白 */
    docsAssetsOk?: boolean;
    /** 返回的是 Bridge 生成的本地接口视图（CDN 不可达时替代 /docs） */
    localViewer?: boolean;
    /** 服务已响应 HTTP（含 404），但没有可打开的页面入口 */
    listening?: boolean;
    error?: string;
  }>;
  /** 读取本机 API 服务的 openapi.json 接口清单（文档 CDN 不可达时的对话内回退） */
  workspaceOpenApiSummary?: (payload: { url: string }) => Promise<{
    ok: boolean;
    title?: string;
    version?: string;
    endpoints?: Array<{ method: string; path: string; summary?: string }>;
    error?: string;
  }>;
  workspaceStopPreview?: () => Promise<{ ok: boolean }>;
  workspaceGetPreviewStatus?: () => Promise<{
    ok: boolean;
    running?: boolean;
    url?: string | null;
    kind?: string | null;
    label?: string | null;
    entryRel?: string | null;
  }>;
  workspaceDetectRunPlan?: (payload: {
    hint?: string;
    userLine?: string;
    preferStatic?: boolean;
    preferPython?: boolean;
    /** 为集成终端运行分配空闲端口并回填 terminalCommand */
    allocatePort?: boolean;
  }) => Promise<{
    ok: boolean;
    kind?: string;
    error?: string;
    label?: string;
    command?: string;
    terminalCommand?: string;
    script?: string;
    entryRel?: string;
    cwdRel?: string;
    port?: number;
    url?: string;
    scanSummary?: string[];
    ctx?: {
      name?: string;
      description?: string;
      framework?: string;
      frameworkVersion?: string;
      scripts?: Record<string, string>;
      deps?: Record<string, string>;
      pythonVersion?: string;
      venv?: string;
    };
  }>;
  workspaceGetExecutionSnapshot: () => Promise<{ ok: boolean; text?: string; error?: string }>;
  /** 从当前工作区根目录读取相对路径文件（UTF-8），供发消息前注入 PRD 等 */
  readWorkspaceTextFile?: (
    relPath: string,
    expectedWorkspace?: string,
  ) => Promise<{
    ok: boolean;
    version?: string;
    missing?: boolean;
    text?: string | null;
    relPath?: string;
    truncated?: boolean;
    binary?: boolean;
    base64?: string | null;
    previewBytes?: number;
    size?: number;
    error?: string;
  }>;
  mutateExplorerPath?: (body: {
    workspaceRoot: string;
    operation: "create-file" | "create-directory" | "rename" | "delete";
    relPath: string;
    expectedFingerprint?: string;
    name?: string;
  }) => Promise<{ ok: boolean; paths?: string[]; checkpointId?: string; error?: string }>;
  workspaceLintFiles?: (
    relPaths: string[],
    mode?: "open" | "full",
  ) => Promise<{
    ok: boolean;
    problems?: {
      relPath: string;
      line: number;
      column: number;
      endLine?: number;
      endColumn?: number;
      severity: "error" | "warning";
      message: string;
      rule?: string | null;
    }[];
    error?: string;
  }>;
  /** 项目规则文件列表（含 .cursor/rules 目录） */
  listWorkspaceProjectRules?: () => Promise<{
    ok: boolean;
    files?: { relPath: string; mtimeMs: number; size: number }[];
    error?: string;
  }>;
  /** TS Language Service：跳转到定义 */
  workspaceTsDefinition?: (payload: {
    relPath: string;
    line: number;
    column: number;
    content?: string;
  }) => Promise<{
    ok: boolean;
    definition?: {
      relPath: string;
      line: number;
      column: number;
      endLine?: number;
      endColumn?: number;
      name?: string | null;
      kind?: string | null;
    } | null;
    error?: string;
  }>;
  /** TS Language Service：当前文件导航树（大纲） */
  workspaceTsNavigationTree?: (payload: { relPath: string; content?: string }) => Promise<{
    ok: boolean;
    symbols?: { name: string; kind: string; line: number }[];
    error?: string;
  }>;
  /** TS Language Service：悬停类型信息 */
  workspaceTsHover?: (payload: {
    relPath: string;
    line: number;
    column: number;
    content?: string;
  }) => Promise<{
    ok: boolean;
    hover?: {
      display: string;
      documentation?: string | null;
      kind?: string | null;
      fromLine: number;
      fromCol: number;
      toLine: number;
      toCol: number;
    } | null;
    error?: string;
  }>;
  workspaceTsTypeDefinition?: (payload: {
    relPath: string;
    line: number;
    column: number;
    content?: string;
  }) => Promise<{
    ok: boolean;
    definition?: {
      relPath: string;
      line: number;
      column: number;
      endLine?: number;
      endColumn?: number;
      name?: string | null;
      kind?: string | null;
    } | null;
    error?: string;
  }>;
  workspaceTsImplementation?: (payload: {
    relPath: string;
    line: number;
    column: number;
    content?: string;
  }) => Promise<{
    ok: boolean;
    definition?: {
      relPath: string;
      line: number;
      column: number;
      endLine?: number;
      endColumn?: number;
      name?: string | null;
      kind?: string | null;
    } | null;
    definitions?: {
      relPath: string;
      line: number;
      column: number;
      endLine?: number;
      endColumn?: number;
      name?: string | null;
      kind?: string | null;
    }[];
    error?: string;
  }>;
  workspaceTsCompletions?: (payload: {
    relPath: string;
    line: number;
    column: number;
    content?: string;
  }) => Promise<{
    ok: boolean;
    completions?: {
      label: string;
      kind: string;
      detail?: string | null;
      insertText?: string;
      sortText?: string;
    }[];
    fromLine?: number;
    fromCol?: number;
    error?: string;
  }>;
  workspaceTsReferences?: (payload: {
    relPath: string;
    line: number;
    column: number;
    content?: string;
  }) => Promise<{
    ok: boolean;
    references?: {
      relPath: string;
      line: number;
      column: number;
      endLine?: number;
      endColumn?: number;
    }[];
    error?: string;
  }>;
  /** TS/JS Call Hierarchy（真 Language Service） */
  workspaceTsCallHierarchy?: (payload: {
    relPath: string;
    line: number;
    column: number;
    content?: string;
  }) => Promise<{
    ok: boolean;
    item?: {
      name: string;
      kind?: string;
      containerName?: string | null;
      relPath: string;
      line: number;
      column: number;
      endLine?: number;
      endColumn?: number;
    } | null;
    incoming?: Array<{
      name: string;
      kind?: string;
      containerName?: string | null;
      relPath: string;
      line: number;
      column: number;
      callCount?: number;
    }>;
    outgoing?: Array<{
      name: string;
      kind?: string;
      containerName?: string | null;
      relPath: string;
      line: number;
      column: number;
      callCount?: number;
    }>;
    error?: string;
  }>;
  workspaceTsRename?: (payload: {
    relPath: string;
    line: number;
    column: number;
    content?: string;
  }) => Promise<{
    ok: boolean;
    canRename?: boolean;
    displayName?: string | null;
    fullDisplayName?: string | null;
    locations?: {
      relPath: string;
      line: number;
      column: number;
      endLine?: number;
      endColumn?: number;
      prefixText?: string | null;
      suffixText?: string | null;
    }[];
    error?: string | null;
  }>;
  workspaceTsSignatureHelp?: (payload: {
    relPath: string;
    line: number;
    column: number;
    content?: string;
  }) => Promise<{
    ok: boolean;
    signatureHelp?: {
      activeSignature: number;
      activeParameter: number;
      items: { label: string; documentation?: string | null }[];
    } | null;
    error?: string;
  }>;
  workspaceTsOrganizeImports?: (payload: { relPath: string; content?: string }) => Promise<{
    ok: boolean;
    content?: string | null;
    changed?: boolean;
    error?: string;
  }>;
  /** TS Language Service 格式化整份文档 */
  workspaceTsFormatDocument?: (payload: { relPath: string; content?: string }) => Promise<{
    ok: boolean;
    content?: string | null;
    changed?: boolean;
    error?: string;
  }>;
  /** 工作区内 ripgrep 内容检索（@codebase） */
  workspaceRipgrep?: (payload: {
    query: string;
    maxResults?: number;
    boostPaths?: string[];
    caseSensitive?: boolean;
    regex?: boolean;
    includeGlob?: string;
    excludeGlob?: string;
  }) => Promise<{
    ok: boolean;
    hits?: { relPath: string; line: number; text: string }[];
    error?: string;
  }>;
  workspaceGraphifyQuery?: (payload: { query: string; budget?: number }) => Promise<{
    ok: boolean;
    markdown?: string;
    files?: string[];
    source?: "json";
    needsUpdate?: boolean;
    error?: string;
  }>;
  graphifyStatus?: () => Promise<{
    ok: boolean;
    graphJson?: boolean;
    graphHtml?: boolean;
    needsUpdate?: boolean;
    cli?: boolean;
    cliKind?: "bin" | "python" | null;
    cliError?: string | null;
    graphMtimeMs?: number;
    updating?: boolean;
    updateError?: string | null;
    error?: string;
  }>;
  graphifyUpdateFiles?: (payload: {
    paths: string[];
  }) => Promise<{ ok: boolean; flagged?: boolean; skipped?: boolean; error?: string }>;
  graphifyPreview?: (payload: GraphifyPreviewRequest) => Promise<{
    ok: boolean;
    workspace?: string;
    error?: string;
    updateError?: string | null;
    updating?: boolean;
    updatedAt?: number;
    version?: string;
    missing?: boolean;
    graph?: GraphifyPreviewGraph;
    indexRevision?: string;
    matches?: GraphifyGraphNode[];
    detail?: GraphifyNodeDetail | null;
  }>;
  onGraphifyChanged?: (
    fn: (detail: { workspace: string; updating: boolean; error: string | null }) => void,
  ) => () => void;
  graphifyLabels?: (payload: { workspace?: string; ids: string[]; generate?: boolean }) => Promise<{
    ok: boolean;
    names?: Record<string, string>;
    reviewed?: string[];
    model?: string;
    error?: string;
  }>;
  /** 本地语义索引构建（BM25 + 可选 Ollama embeddings） */
  workspaceCodeIndexBuild?: (payload?: { embed?: boolean; embedModel?: string }) => Promise<{
    ok: boolean;
    chunkCount?: number;
    fileCount?: number;
    hybrid?: boolean;
    error?: string;
  }>;
  workspaceCodeIndexSearch?: (payload: {
    query: string;
    maxResults?: number;
    boostPaths?: string[];
  }) => Promise<{
    ok: boolean;
    hits?: {
      relPath: string;
      line: number;
      endLine?: number;
      text: string;
      snippet?: string;
      score?: number;
    }[];
    hybrid?: boolean;
    searchMode?: "hybrid" | "keyword";
    embeddingUnavailable?: boolean;
    vectorCount?: number;
    chunkCount?: number;
    error?: string;
  }>;
  workspaceCodeIndexStatus?: () => Promise<{
    ok: boolean;
    ready?: boolean;
    hybrid?: boolean;
    searchMode?: "hybrid" | "keyword";
    embeddingUnavailable?: boolean;
    vectorCount?: number;
    chunkCount?: number;
    error?: string;
  }>;
  workspaceCodeIndexUpdateFiles?: (payload: {
    paths: string[];
  }) => Promise<{ ok: boolean; updated?: number; hybrid?: boolean; error?: string }>;
  /** 启动 Ollama（如需）+ 拉取嵌入模型 + 重建 hybrid 索引 */
  workspaceCodeIndexEnsureHybrid?: (payload?: {
    embedModel?: string;
    ollamaBase?: string;
  }) => Promise<{
    ok: boolean;
    hybrid?: boolean;
    chunkCount?: number;
    embedModel?: string;
    ollamaStarted?: boolean;
    modelPulled?: boolean;
    error?: string;
  }>;
  /**
   * Host 侧 Agent 工具环（search/read/search_replace/write/run_command/run_tests/diagnostics/git_status）。
   * 写盘受 Agent/Ask/Plan 约束；requestId 用于流式轨迹与中止。
   */
  hostAgentPrompt?: (payload: {
    userLine: string;
    priorMessages?: { role: string; content: string }[];
    model?: string;
    orchestratorModel?: string;
    /** 已解析的模型归属；手选时用于禁止跨本地/云端重解释 */
    modelMode?: "claude-code" | "local-mcp";
    maxTurns?: number;
    requestId?: string;
    /** 打开文件 / Problems 等短上下文（非占位） */
    contextAppendix?: string;
    /** 回合策略：与 turn-policy 对齐，禁止底栏 Agent + 问答误写盘 */
    allowWrites?: boolean;
    autoApplyWrites?: boolean;
    readOnlyTurn?: boolean;
    interactionMode?: "ask" | "plan" | "agent";
    systemConstraint?: string;
    requireAppliedWrite?: boolean;
    resumePendingAgentWork?: boolean;
    resumeExistingOnly?: boolean;
    sessionId?: string;
    planId?: string;
    taskPrompt?: string;
    turnIntent?: "readonly" | "write" | "chat";
    mcpIntentText?: string;
    resumeState?: { todos: import("@/lib/agent-turn-meta").AgentTodoItem[] };
    /** 仅用于恢复同一 requestId 的结构化模型超时终态。 */
    resumeTransientFailure?: boolean;
    contextLevel?: "none" | "slim-product" | "agent-full";
    /** Host 可调用的 MCP 服务器；工作区写工具仍由内置编辑引擎负责。 */
    allowedMcpServers?: string[];
  }) => Promise<{
    ok: boolean;
    content?: string;
    error?: string | null;
    errorType?: string;
    retryable?: boolean;
    aborted?: boolean;
    deferredWrites?: { path: string; content: string }[];
    writtenPaths?: string[];
    alreadyAppliedPaths?: string[];
    filePatches?: {
      path: string;
      before?: string;
      after?: string;
      checkpointBefore?: string;
      beforeTruncated?: boolean;
      afterTruncated?: boolean;
      isNewFile?: boolean;
      operation?: "create" | "edit" | "delete" | "move";
      undoPaths?: string[];
    }[];
    verified?: boolean;
    todos?: {
      id: string;
      title: string;
      status: "pending" | "in_progress" | "completed";
    }[];
    rolledBack?: boolean;
    rolledBackPaths?: string[];
    rollbackFailures?: { path: string; error: string }[];
    toolTrace?: {
      tool: string;
      detail?: string;
      path?: string;
      args?: Record<string, unknown>;
      ok?: boolean;
      output?: string;
      exitCode?: number;
    }[];
    mode?: string;
    model?: string;
    backend?: string;
    checkpointId?: string | null;
    proposal?: import("@/lib/agent-turn-meta").AgentProposal;
    execution?: import("@/lib/agent-turn-meta").AgentExecutionProgress;
  }>;
  /** 使用当前选中模型识别口语/听写文本意图；不调用工具或写盘。 */
  hostAgentClassifyIntent?: (payload: {
    requestId?: string;
    userLine: string;
    priorMessages?: { role: string; content: string }[];
    model: string;
    modelMode?: "claude-code" | "local-mcp";
    interactionMode: "ask" | "plan" | "agent";
    hasPendingAgentWork: boolean;
    hasCompletedAgentWork?: boolean;
    proposals?: Pick<import("@/lib/agent-turn-meta").AgentProposal, "id" | "objective">[];
    resumableRuns?: {
      id: string;
      objective: string;
      step?: string;
      model?: string;
      updatedAt?: string;
    }[];
  }) => Promise<{
    ok: boolean;
    intent?: "chat" | "readonly" | "write" | "run" | "continue" | "tool";
    planId?: string;
    clarifyPlan?: boolean;
    resumeRequestId?: string;
    clarifyResume?: boolean;
    model?: string;
    backend?: string;
    error?: string;
  }>;
  hostAgentAbort?: (request: {
    requestId: string;
    source: "user-stop";
  }) => Promise<{ ok: boolean; error?: string }>;
  hostAgentResolveContinuation?: (request: { sessionId: string }) => Promise<
    | {
        state: "resumable";
        run: import("@/lib/agent-turn-meta").AgentTurnMeta & { requestId: string };
      }
    | { state: "missing" | "completed" | "active" | "mcp-outcome-unknown" | "other-session" }
    | { state: "other-workspace"; workspace: string }
    | { state: "other-workspaces"; workspaces: string[] }
  >;
  hostAgentStatus?: (request: { requestId: string }) => Promise<{
    exists: boolean;
    requestId?: string;
    state: "missing" | "queued" | "running" | "succeeded" | "failed" | "cancelled";
    attempts?: number;
    recovered?: boolean;
    interactionMode?: "ask" | "plan" | "agent";
    startedAt?: string | null;
    updatedAt?: string | null;
    completedAt?: string | null;
    progress?: import("@/lib/agent-turn-meta").AgentExecutionProgress | null;
    result?:
      | ({ ok: boolean; content?: string; error?: string | null; aborted?: boolean } & Record<
          string,
          unknown
        >)
      | null;
  }>;
  /** 中止 Agent 工具环中的受控 run_command（可按 runId） */
  workspaceAbortRunCommand?: (runId?: string) => Promise<{ ok: boolean; aborted?: number }>;
  /** npm 全局安装并探测 Claude Code CLI */
  claudeCodeEnsureCli?: () => Promise<{
    ok: boolean;
    claudePath?: string;
    versionLine?: string;
    installed?: boolean;
    error?: string;
    hint?: string;
    message?: string;
  }>;
  workspaceTsCodeFixes?: (payload: {
    relPath: string;
    line: number;
    column: number;
    endLine?: number;
    endColumn?: number;
    content?: string;
    errorCodes?: number[];
  }) => Promise<{
    ok: boolean;
    fixes?: {
      id: string;
      description: string;
      fixName?: string | null;
      changes: {
        fileName: string;
        textChanges: { start: number; length: number; newText: string }[];
      }[];
    }[];
    error?: string;
  }>;
  workspaceTsApplyCodeFix?: (payload: {
    relPath: string;
    content?: string;
    fix: {
      changes: {
        fileName: string;
        textChanges: { start: number; length: number; newText: string }[];
      }[];
    };
  }) => Promise<{
    ok: boolean;
    content?: string;
    files?: { path: string; content: string }[];
    changed?: boolean;
    error?: string;
  }>;
  /** 探测多语言外部 LSP 候选 */
  workspaceDetectExternalLsp?: () => Promise<{
    ok: boolean;
    languages?: {
      id: string;
      detected: boolean;
      commandAvailable?: boolean;
      serverHint: string | null;
      running?: boolean;
      lastError?: string | null;
    }[];
    error?: string;
  }>;
  workspaceExternalLspStatus?: () => Promise<{
    ok: boolean;
    languages?: {
      id: string;
      detected: boolean;
      commandAvailable?: boolean;
      serverHint: string | null;
      installHint?: string | null;
      running?: boolean;
      lastError?: string | null;
    }[];
    error?: string;
  }>;
  workspacePythonDefinition?: (payload: {
    relPath: string;
    line: number;
    column: number;
    content?: string;
  }) => Promise<{
    ok: boolean;
    definition?: {
      relPath: string;
      line: number;
      column: number;
      endLine?: number;
      endColumn?: number;
    } | null;
    error?: string;
  }>;
  workspacePythonHover?: (payload: {
    relPath: string;
    line: number;
    column: number;
    content?: string;
  }) => Promise<{
    ok: boolean;
    hover?: {
      display: string;
      documentation?: string | null;
      kind?: string | null;
      fromLine: number;
      fromCol: number;
      toLine: number;
      toCol: number;
    } | null;
    error?: string;
  }>;
  workspacePythonCompletions?: (payload: {
    relPath: string;
    line: number;
    column: number;
    content?: string;
  }) => Promise<{
    ok: boolean;
    completions?: {
      label: string;
      kind: string;
      detail?: string | null;
      insertText?: string;
      sortText?: string;
    }[];
    fromLine?: number;
    fromCol?: number;
    error?: string;
  }>;
  workspacePythonReferences?: (payload: {
    relPath: string;
    line: number;
    column: number;
    content?: string;
  }) => Promise<{
    ok: boolean;
    references?: {
      relPath: string;
      line: number;
      column: number;
      endLine?: number;
      endColumn?: number;
    }[];
    error?: string;
  }>;
  workspacePythonRename?: (payload: {
    relPath: string;
    line: number;
    column: number;
    content?: string;
    newName?: string;
  }) => Promise<{
    ok: boolean;
    canRename?: boolean;
    displayName?: string | null;
    locations?: {
      relPath: string;
      line: number;
      column: number;
      endLine?: number;
      endColumn?: number;
    }[];
    error?: string | null;
  }>;
  workspaceExternalLspDefinition?: DesktopApi["workspacePythonDefinition"];
  workspaceExternalLspHover?: DesktopApi["workspacePythonHover"];
  workspaceExternalLspCompletions?: DesktopApi["workspacePythonCompletions"];
  workspaceExternalLspReferences?: DesktopApi["workspacePythonReferences"];
  workspaceExternalLspRename?: DesktopApi["workspacePythonRename"];
  /** Python/Go/Rust DocumentSymbol（真 LSP） */
  workspaceExternalLspDocumentSymbols?: (payload: {
    relPath: string;
    content?: string;
  }) => Promise<{
    ok: boolean;
    symbols?: {
      name: string;
      kind: string;
      line: number;
      column: number;
      endLine?: number;
      endColumn?: number;
      depth?: number;
    }[];
    error?: string;
  }>;
  /** Python/Go/Rust Call Hierarchy（真 LSP） */
  workspaceExternalLspCallHierarchy?: (payload: {
    relPath: string;
    line: number;
    column: number;
    content?: string;
  }) => Promise<{
    ok: boolean;
    item?: {
      name: string;
      kind?: string;
      containerName?: string | null;
      relPath: string;
      line: number;
      column: number;
      endLine?: number;
      endColumn?: number;
    } | null;
    incoming?: Array<{
      name: string;
      kind?: string;
      containerName?: string | null;
      relPath: string;
      line: number;
      column: number;
      callCount?: number;
    }>;
    outgoing?: Array<{
      name: string;
      kind?: string;
      containerName?: string | null;
      relPath: string;
      line: number;
      column: number;
      callCount?: number;
    }>;
    error?: string;
  }>;
  listWorkspaceMarkdownFiles?: () => Promise<{
    ok: boolean;
    files?: { relPath: string; mtimeMs: number; size: number }[];
    error?: string;
  }>;
  /** 侧栏「文件」：当前工作区根下目录树（主进程裁剪体积） */
  listWorkspacePanelTree?: () => Promise<{
    ok: boolean;
    root?: string | null;
    tree?: WorkspacePanelTreeNode[];
    /** 文件过多 / 层级过深时列表被截断，UI 需明确提示，而不是显示半棵树 */
    truncated?: boolean;
    /** git status --porcelain 中的相对路径，供资源管理器「已修改」圆点 */
    gitChanged?: string[];
    /** git status 字母（U/M/A/…） */
    gitStatus?: { path: string; letter: string }[];
    error?: string | null;
  }>;
  /** 侧栏「Shell」：工作区内只读 Git 快照（非交互终端） */
  workspaceGetShellSnapshot?: () => Promise<{
    ok: boolean;
    text?: string;
    error?: string | null;
  }>;
  /** 侧栏提交图谱：结构化 git log */
  workspaceGetGitCommitLog?: (limit?: number) => Promise<{
    ok: boolean;
    commits?: { hash: string; subject: string }[];
    error?: string | null;
  }>;
  /** 侧栏「改动」：`git diff HEAD` 文本（可能截断） */
  workspaceGetGitDiff?: () => Promise<{
    ok: boolean;
    diff?: string;
    statusLine?: string;
    error?: string | null;
  }>;
  /** Agent 写盘后：仅这些路径的 `git diff HEAD -- paths` */
  workspaceGetGitDiffPaths?: (payload: { paths: string[] }) => Promise<{
    ok: boolean;
    diff?: string;
    paths?: string[];
    error?: string | null;
  }>;
  workspaceGetGitDiffVsBase?: (payload?: { base?: string }) => Promise<{
    ok: boolean;
    diff?: string;
    baseBranch?: string | null;
    error?: string | null;
  }>;
  workspaceGitCommit?: (payload: {
    message: string;
    stageAll?: boolean;
  }) => Promise<{ ok: boolean; output?: string | null; error?: string | null }>;
  /** 撤销单个已跟踪文件的未提交改动 */
  workspaceGitDiscardFile?: (payload: {
    path: string;
  }) => Promise<{ ok: boolean; path?: string; error?: string | null }>;
  /** 精确恢复一次 Agent 事务；仅在文件仍保持 Agent 最后写入状态时生效。 */
  workspaceRestoreAgentCheckpoint?: (payload: { id: string; paths?: string[] }) => Promise<{
    ok: boolean;
    restored: string[];
    failed?: { path: string; error: string }[];
    error?: string | null;
  }>;
  workspaceGitRemoteSync?: (payload: {
    action: "fetch" | "pull" | "push";
  }) => Promise<{ ok: boolean; output?: string | null; error?: string | null }>;
  /** 工作区目录变更（选择 / 清除）后由主进程广播 */
  onWorkspaceChanged?: (
    fn: (detail: {
      workspace: string | null;
      paths?: string[];
      rename?: { from: string; to: string };
    }) => void,
  ) => () => void;
  /** `.cursor/rules` / 根规则文件变更（热更新） */
  onWorkspaceRulesChanged?: (
    fn: (detail: {
      workspace: string | null;
      files?: { relPath: string; mtimeMs: number; size: number }[];
    }) => void,
  ) => () => void;
  /** 轻量级文件存在性检查（仅 stat，不读内容） */
  fileStat?: (relPath: string) => Promise<{
    ok: boolean;
    exists: boolean;
    size?: number;
    error?: string;
  }>;
  /** 后台执行 graphify update 更新知识图谱，含 HTML 导出 */
  buildGraph?: (payload?: { exportHtml?: boolean }) => Promise<{
    ok: boolean;
    graphJson?: boolean;
    graphHtml?: boolean;
    output?: string;
    error?: string;
  }>;
  /** 生成状态着色图谱 HTML */
  buildStatusViz?: () => Promise<{
    ok: boolean;
    htmlPath?: string;
    error?: string;
  }>;
  /** 读取节点状态统计数据 */
  nodeStatus?: () => Promise<{
    ok: boolean;
    counts?: {
      completed: number;
      inProgress: number;
      pending: number;
      optimizable: number;
      total: number;
    };
    error?: string;
  }>;
  /** 图谱驱动并行执行：自动分解社区 → 并行分配 Agent → 汇总 */
  graphDecomposeAndExecute?: (payload: {
    task: string;
    modelId?: string;
    needSynthesis?: boolean;
    synthesisStem?: string;
  }) => Promise<{
    ok: boolean;
    error?: string;
    subtasks?: Array<{
      communityId: number;
      communityName: string;
      agentName: string;
      fileCount: number;
      dominantDir: string;
      level: number;
    }>;
    agentTasks?: Array<{
      agent: string;
      communityCount: number;
      instruction: string;
    }>;
    levels?: number[][];
    hasCycle?: boolean;
    metadata?: {
      totalCommunities: number;
      totalNodes: number;
      communityAgentMap: Record<string, string[]>;
      levelCount: number;
    };
    outputs?: Array<{
      agentName: string;
      ok: boolean;
      output: string;
      error: string | null;
    }>;
    synthesis?: {
      ok: boolean;
      output: string;
      error: string | null;
    } | null;
    totalElapsed?: number;
  }>;
  /** ~/.claude/memory/ 下经验库与写盘索引尾部，供多 Agent 共享（见 memory-cross-agent.js；仅 Electron 预加载） */
  getCrossAgentContext?: (opts?: { workspacePath?: string | null }) => Promise<{
    ok: boolean;
    text: string;
    error?: string | null;
  }>;
  getChatSettings: () => Promise<{
    ollamaBase: string;
    model: string;
    /** MCP ollama_chat 建议使用的本机模型标签 */
    localOllamaModel?: string;
    claudeCliPath?: string;
    /** claude-code：需登录 Claude Code；local-mcp：本机 Ollama 编排 + MCP，无需 Anthropic 登录 */
    orchestrationMode?: "claude-code" | "local-mcp";
    /** 本地编排时注入的 Agent 文件名（可带或不带 .md） */
    localAgentBasename?: string;
    /** 按工作区根路径记忆的 Agent basename */
    agentBasenameByWorkspace?: Record<string, string>;
    /** 一键确认写入时的默认相对路径（无可解析 workspace-write 时使用） */
    defaultConfirmWritePath?: string;
    /**
     * 本地 MCP 编排用：含 mcpServers 的 JSON 绝对路径；空则读 ~/.claude/config.json 再试 mcp.json
     */
    mcpConfigAbsolutePath?: string;
    /** 本地 MCP 编排工具循环详细日志（会话级；勿在正式安装包内写死 DEBUG 环境变量） */
    devMcpOrchDebug?: boolean;
    cloudModelCatalog?: string[];
    /** 用户在「模型配置」中手动添加的本地 Ollama 模型 */
    localModelCatalog?: string[];
    /** Workbench「添加云模型」写入的项目内供应商 ID */
    cloudProviderCatalog?: string[];
    /** 聊天区已启用的云供应商 ID */
    chatEnabledCloudProviders?: string[];
    /** 聊天区已启用的本地模型 ID */
    chatEnabledLocalModels?: string[];
    /** Auto 优先云模型（须在启用池内；空=池首） */
    preferredCloudModel?: string;
    /** Auto 优先本地模型（须在启用池内；空=池首） */
    preferredLocalModel?: string;
    /** Auto 路由锁；手选具体模型仍具有最高优先级。 */
    modelRouteLock?: "auto" | "local" | "cloud";
    /** 单个 Host Agent 回合 token/费用上限；0=不限。 */
    agentTurnTokenLimit?: number;
    agentTurnCostLimitUsd?: number;
    /** 模型能力显式覆盖 { [modelId]: { tools?, vision? } } */
    modelCapabilityOverrides?: Record<
      string,
      { tools?: boolean; vision?: boolean; contextLength?: number | null }
    >;
    /** 个人 fork：push 与个人 pull 共用（origin） */
    personalGithubRepo?: string;
    /** Git 提交身份：push / 个人 pull 共用 */
    gitUserName?: string;
    gitUserEmail?: string;
    /** 官方 upstream：仅官方 path-scoped pull */
    upstreamGithubRepo?: string;
    /** 模型单价表 { modelName: { inputPer1M, outputPer1M } } */
    tokenPricing?: Record<string, { inputPer1M: number; outputPer1M: number; currency?: string }>;
    /** MCP Ollama 聊天工具名（空=默认 ollama_chat） */
    mcpChatToolName?: string;
    /** MCP 模型列举工具名（空=默认 ollama_list_models） */
    mcpListModelsToolName?: string;
  }>;
  getUiPrefs?: () => Promise<{
    ok: boolean;
    prefs?: {
      themeMode: "light" | "dark" | "system";
      bridgeUrl: string;
      localSecret?: string;
      defaultSessionTag?: string;
      layoutStorage?: Record<string, string>;
      skipCheckpointConfirm?: boolean;
      defaultTerminalShell?: "bash" | "zsh";
      ghostTextEnabled?: boolean;
      completionMode?: "ghost" | "lsp" | "both";
    };
    error?: string;
  }>;
  saveUiPrefs?: (body: {
    themeMode?: "light" | "dark" | "system";
    bridgeUrl?: string;
    localSecret?: string;
    defaultSessionTag?: string;
    layoutStorage?: Record<string, string>;
    skipCheckpointConfirm?: boolean;
    defaultTerminalShell?: "bash" | "zsh";
    ghostTextEnabled?: boolean;
    completionMode?: "ghost" | "lsp" | "both";
  }) => Promise<{
    ok: boolean;
    prefs?: {
      themeMode: "light" | "dark" | "system";
      bridgeUrl: string;
      localSecret?: string;
      defaultSessionTag?: string;
      layoutStorage?: Record<string, string>;
      skipCheckpointConfirm?: boolean;
      defaultTerminalShell?: "bash" | "zsh";
      ghostTextEnabled?: boolean;
      completionMode?: "ghost" | "lsp" | "both";
    };
    error?: string;
  }>;
  getProjectDbInfo?: () => Promise<{
    ok: boolean;
    dbPath?: string;
    dataDir?: string;
    legacyDir?: string;
    error?: string;
  }>;
  saveChatSettings: (body: {
    ollamaBase?: string;
    model?: string;
    localOllamaModel?: string;
    claudeCliPath?: string;
    orchestrationMode?: "claude-code" | "local-mcp";
    localAgentBasename?: string;
    agentBasenameByWorkspace?: Record<string, string>;
    defaultConfirmWritePath?: string;
    mcpConfigAbsolutePath?: string;
    devMcpOrchDebug?: boolean;
    cloudModelCatalog?: string[];
    localModelCatalog?: string[];
    cloudProviderCatalog?: string[];
    chatEnabledCloudProviders?: string[];
    chatEnabledLocalModels?: string[];
    preferredCloudModel?: string;
    preferredLocalModel?: string;
    modelRouteLock?: "auto" | "local" | "cloud";
    agentTurnTokenLimit?: number;
    agentTurnCostLimitUsd?: number;
    modelCapabilityOverrides?: Record<
      string,
      { tools?: boolean; vision?: boolean; contextLength?: number | null }
    >;
    personalGithubRepo?: string;
    gitUserName?: string;
    gitUserEmail?: string;
    upstreamGithubRepo?: string;
    tokenPricing?: Record<string, { inputPer1M: number; outputPer1M: number; currency?: string }>;
  }) => Promise<unknown>;
  cloudProvidersStatus?: () => Promise<{
    ok: boolean;
    configured: boolean;
    storage?: string;
    error?: string;
  }>;
  cloudProvidersProviderNeedsCcr?: (opts: { name: string }) => Promise<{
    ok: boolean;
    needsCcr: boolean;
    ccrEndpoint: string;
    reason: string;
    error?: string;
  }>;
  cloudProvidersListKnownProviders?: () => Promise<{
    ok: boolean;
    providers: {
      name: string;
      needsCcr: boolean;
      ccrApiBase?: string;
      defaultEndpoint?: string;
      defaultInputPrice?: number;
      defaultOutputPrice?: number;
    }[];
    error?: string;
  }>;
  cloudProvidersListProviders?: () => Promise<{
    ok: boolean;
    providers?: CloudProviderSummary[];
    error?: string;
  }>;
  cloudProvidersGetModelPools?: () => Promise<{
    ok: boolean;
    chat?: ModelCatalogPools;
    configured?: ModelCatalogPools;
    invokableProviderIds?: string[];
    catalogProviderIds?: string[];
    localModelError?: string;
    error?: string;
  }>;
  cloudProvidersUpsertProvider?: (body: {
    id?: string;
    name: string;
    endpoint: string;
    apiKey?: string;
    homepage?: string;
    sonnetModel?: string;
    haikuModel?: string;
    opusModel?: string;
    extraModels?: string | string[];
    setCurrent?: boolean;
    syncWorkbench?: boolean;
    notes?: string;
    inputPrice?: number;
    outputPrice?: number;
    currency?: string;
  }) => Promise<{
    ok: boolean;
    providerId?: string;
    provider?: CloudProviderSummary;
    importLink?: string;
    error?: string;
    ccrNeedsRestart?: boolean;
  }>;
  cloudProvidersDeleteProvider?: (body: {
    providerId: string;
  }) => Promise<{ ok: boolean; providerId?: string; error?: string }>;
  cloudProvidersSetCurrentProvider?: (body: {
    providerId: string;
    model?: string;
    syncWorkbench?: boolean;
  }) => Promise<{ ok: boolean; providerId?: string; model?: string; error?: string }>;
  cloudProvidersSyncWorkbench?: () => Promise<{
    ok: boolean;
    providerId?: string;
    providerName?: string;
    model?: string;
    baseUrl?: string;
    modelCount?: number;
    error?: string;
  }>;
  cloudProvidersRefreshCloudModels?: (opts?: { fetchRemote?: boolean }) => Promise<{
    ok: boolean;
    models?: string[];
    remoteModels?: string[];
    cloudModelCatalog?: string[];
    error?: string;
  }>;
  cloudProvidersFetchProviderModels?: (body: {
    providerName: string;
    endpoint?: string;
    apiKey: string;
  }) => Promise<{
    ok: boolean;
    models?: string[];
    error?: string;
    defaultInputPrice?: number;
    defaultOutputPrice?: number;
    defaultCurrency?: string;
  }>;
  getDefaultModelPricing?: () => Promise<
    Record<string, { inputPer1M: number; outputPer1M: number }>
  >;
  chooseClaudeCliExecutable: () => Promise<{
    ok: boolean;
    path: string | null;
    error?: string;
  }>;
  loadChatSessions: () => Promise<{
    version?: number;
    activeId: string;
    activeByWorkspace?: Record<string, string>;
    composerDrafts?: Record<
      string,
      {
        input?: string;
        pendingImages?: unknown[];
        pendingTerminalSnippets?: unknown[];
        pendingFiles?: unknown[];
      }
    >;
    sessions: {
      id: string;
      title: string;
      modelId: string;
      workspacePath?: string | null;
      history: ChatHistoryMsg[];
      historyRevision?: number;
    }[];
  }>;
  saveChatSessions: (payload: {
    activeId: string;
    historyRewrite?: import("@/lib/chat-send-helpers").ChatHistoryRewrite;
    activeByWorkspace?: Record<string, string>;
    composerDrafts?: Record<
      string,
      {
        input?: string;
        pendingImages?: unknown[];
        pendingTerminalSnippets?: unknown[];
        pendingFiles?: unknown[];
      }
    >;
    sessions: {
      id: string;
      title: string;
      modelId: string;
      workspacePath?: string | null;
      history: ChatHistoryMsg[];
      historyRevision?: number;
    }[];
  }) => Promise<{ ok?: boolean; error?: string }>;
  listOllamaModels: (base: string) => Promise<{
    ok: boolean;
    models?: string[];
    modelDetails?: Array<{
      name: string;
      capabilities?: { tools?: boolean; vision?: boolean };
      contextLength?: number | null;
      digest?: string;
    }>;
    error?: string;
  }>;
  modelsCapabilities: (payload: {
    action?: "get" | "assert" | "refreshLocal" | "snapshot";
    modelId?: string;
    pool?: "local" | "cloud";
    needsTools?: boolean;
    needsVision?: boolean;
    providerName?: string;
    ollamaBase?: string;
  }) => Promise<{
    ok: boolean;
    record?: {
      name: string;
      capabilities?: { tools?: boolean; vision?: boolean; contextLength?: number | null };
      contextLength?: number | null;
      source?: string;
    };
    models?: Array<{
      name: string;
      capabilities?: { tools?: boolean; vision?: boolean; contextLength?: number | null };
      contextLength?: number | null;
      source?: string;
    }>;
    names?: string[];
    error?: string;
    overrides?: Record<
      string,
      { tools?: boolean; vision?: boolean; contextLength?: number | null }
    >;
  }>;
  /** 单轮 headless：当前工作区下执行 `claude -p`，加载 ~/.claude MCP/Skills */
  claudeCodePrompt: (payload: {
    prompt: string;
    model?: string;
    requestId?: string;
    claudeSessionId?: string;
    sessionName?: string;
    isNewClaudeSession?: boolean;
    attachmentCount?: number;
    timeoutMs?: number;
    /** Ask/Plan→plan；Agent→acceptEdits（） */
    permissionMode?: "plan" | "default" | "acceptEdits" | "auto";
    attachments?: { kind: "image"; name?: string; mime?: string; dataUrl: string }[];
  }) => Promise<{
    ok: boolean;
    content?: string;
    error?: string | null;
    aborted?: boolean;
    claudeSessionId?: string;
    /** CLI Edit/Write 已落盘路径 */
    writtenPaths?: string[];
    toolWrittenPaths?: string[];
    /** 写前/写后补丁（气泡 Diff；tool_use 时快照） */
    filePatches?: {
      path: string;
      before?: string;
      after?: string;
      checkpointBefore?: string;
      beforeTruncated?: boolean;
      afterTruncated?: boolean;
      isNewFile?: boolean;
    }[];
  }>;
  /** 中止对应 requestId 的 Claude Code CLI 子进程 */
  claudeCodeAbort: (requestId: string) => Promise<{ ok: boolean }>;
  /** Claude Code CLI 可用的 `--model` 别名列表（sonnet / opus / haiku） */
  claudeCodeListModels: () => Promise<{ ok: boolean; models?: string[]; error?: string | null }>;
  /** 本机 Ollama 为编排大脑，经 MCP 调工具链（无需 Claude Code 登录） */
  localOrchestrationPrompt: (payload: {
    priorMessages: {
      role: "user" | "assistant";
      content: string;
      attachments?: { kind: "image"; name?: string; mime?: string; dataUrl: string }[];
    }[];
    userLine: string;
    /** 用户原始输入（未拼工作区注入）；语言检测与同语校验以此为准 */
    languageSourceLine?: string;
    userAttachments?: { kind: "image"; name?: string; mime?: string; dataUrl: string }[];
    orchestratorModel: string;
    requestId?: string;
    /** 仅本轮：覆盖设置中的 Agent 文件名，如 project-manager.md（与 /agent 指令一致） */
    agentBasenameOverride?: string;
    /** 只读问答：禁止工具写盘 / workspace-write（与底栏 Agent 模式无关） */
    readOnlyTurn?: boolean;
    /** 强制本地直聊（不进 MCP 工具环） */
    forceDirectChat?: boolean;
    /** 回合策略写入 system 的短约束 */
    systemConstraint?: string;
    /** 工作台交互模式 ask|plan|agent（服务端再算策略用） */
    interactionMode?: "ask" | "plan" | "agent";
    /** 是否允许本轮写盘（与 turn-policy.allowWrites 一致） */
    allowWrites?: boolean;
    /** 是否自动落盘（仅 Agent + 变更意图） */
    autoApplyWrites?: boolean;
    /** 项目规则/记忆等，勿混入 userLine；由编排层注入系统或跨 Agent 上下文 */
    contextAppendix?: string;
  }) => Promise<{
    ok: boolean;
    content?: string;
    error?: string | null;
    aborted?: boolean;
    /** 本地编排层附加说明（如 Ollama 曾拒绝 tools 而已降级重试） */
    orchestrationHints?: string[];
    /** Agent 模式：search_replace / write_file / workspace-write 工具已落盘路径 */
    toolWrittenPaths?: string[];
    /** 写前/写后补丁（气泡 Diff） */
    filePatches?: {
      path: string;
      before?: string;
      after?: string;
      isNewFile?: boolean;
    }[];
    /** Plan 模式：暂存待 Accept 的路径 */
    deferredWritePaths?: string[];
    writeMode?: "ask" | "plan" | "agent";
    /**
     * 工具环实测轨迹：offered=实际发给模型的 function.name；
     * called=本回合已执行的 tool_calls 数。called===0 时 UI 展示「未调用工具」。
     */
    toolsTrace?: { offered: string[]; called: number };
  }>;
  localOrchestrationAbort: (requestId: string) => Promise<{ ok: boolean }>;
  /** 直接调用云供应商 API（绕过 Claude CLI，适用于未安装 Claude Code 的用户） */
  cloudDirectPrompt: (payload: {
    prompt: string;
    model?: string;
    requestId?: string;
    timeoutMs?: number;
  }) => Promise<{ ok: boolean; content?: string; error?: string | null; aborted?: boolean }>;
  /** 中止进行中的直接 API 请求 */
  cloudDirectAbort: (requestId: string) => Promise<{ ok: boolean }>;
  /** 将系统对话框返回的图片路径读成聊天用附件（仅图片扩展名） */
  readReferenceFilesAsImageAttachments: (filePaths: string[]) => Promise<{
    ok: boolean;
    items?: {
      kind: "image";
      name: string;
      mime: string;
      dataUrl: string;
    }[];
  }>;
  /** 将聊天附图落盘到工作区 `.claudecode/chat-images/`（供 Claude Read 工具） */
  saveChatImageAttachments?: (
    attachments: {
      kind: "image";
      name?: string;
      mime?: string;
      dataUrl: string;
    }[],
  ) => Promise<{ ok: boolean; paths?: string[]; error?: string }>;
  /** 附图预解析：DeepSeek 等不支持视觉时，用本机 Ollama 视觉模型写入文字描述 */
  enrichChatUserLineForImages?: (payload: {
    userLine: string;
    userAttachments: { kind: "image"; name?: string; mime?: string; dataUrl: string }[];
    orchestratorModel?: string;
  }) => Promise<{ userLine: string; images?: string[]; visionModel?: string | null }>;
  openExternal: (url: string) => Promise<unknown>;
  /** 启动或聚焦 Electron 桌面窗口（内嵌浏览器必需） */
  launchDesktopApp: (opts?: {
    browserUrl?: string;
    browserHostOnly?: boolean;
    mode?: string;
  }) => Promise<{ ok?: boolean; error?: string }>;
  consumePendingDesktopBrowser: () => Promise<{
    ok?: boolean;
    url?: string | null;
    error?: string;
  }>;
  onDesktopOpenBrowser?: (fn: (detail: { url?: string }) => void) => () => void;
  restartClaudeCodeDesktop: () => Promise<{ ok?: boolean; error?: string }>;
  /** 检测本机 `claude` CLI 路径、版本、npm registry 最新版（仅 npm 分发说明） */
  claudeCodeCliStatus: () => Promise<{
    ok: boolean;
    error?: string;
    /** 用户配置里保存的原始路径（可含 ~） */
    configuredPath?: string;
    claudePath?: string;
    versionLine?: string;
    /** manual=使用下面配置路径，path=从 PATH 解析 */
    detectionSource?: "manual" | "path";
    latestNpmVersion?: string;
    hint?: string;
  }>;
  claudeCodeDoctor: () => Promise<{
    ok: boolean;
    content?: string;
    exitCode?: number;
    error?: string | null;
  }>;
  claudeProjectsListRecent: (opts?: { workspacePath?: string | null; limit?: number }) => Promise<{
    ok: boolean;
    sessions?: {
      sessionId: string;
      title: string;
      model: string;
      lastActivityMs: number;
      cwd?: string;
      source: string;
    }[];
    error?: string;
  }>;
  claudeProjectsUsageSummary: (opts?: {
    workspacePath?: string | null;
    startMs?: number;
    endMs?: number;
  }) => Promise<{
    ok: boolean;
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    costUsd?: number;
    costUsdFormatted?: string;
    turns?: number;
    sessionsInRange?: number;
    error?: string;
  }>;
  /** 从 workbench.db 读取已聚合的用量 KPI（按日/小时桶缓存） */
  getUsageSummary?: (opts?: { startMs?: number; endMs?: number }) => Promise<{
    ok: boolean;
    summary?: UsageStatsSummary;
    daily?: Array<UsageStatsSummary & { date: string }>;
    hourly?: Array<UsageStatsSummary & { hourStartMs: number; label: string }>;
    lastBuiltAt?: number | null;
    error?: string;
  }>;
  /** 从当前会话历史全量重建用量统计缓存 */
  rebuildUsageStats?: () => Promise<{ ok: boolean; lastBuiltAt?: number | null; error?: string }>;
  mcpHealthCheckAll: () => Promise<{
    ok: boolean;
    missing?: boolean;
    okCount?: number;
    total?: number;
    servers?: {
      name: string;
      status: string;
      transport?: string;
      error?: string | null;
      last_health_at?: string;
    }[];
    error?: string;
  }>;
  mcpHealthCheckOne: (name: string) => Promise<{
    ok: boolean;
    server?: {
      name: string;
      status: string;
      transport?: string;
      error?: string | null;
      last_health_at?: string;
    };
    repaired?: boolean;
    repairs?: string[];
    error?: string;
  }>;
  /** 读取 workbench.db 中缓存的 MCP 健康快照（启动时或手动检查后写入） */
  mcpGetHealthSnapshot: () => Promise<{
    ok: boolean;
    configPath?: string | null;
    missing?: boolean;
    snapshot?: {
      version?: number;
      configPath?: string;
      checkedAt?: string;
      servers?: Record<
        string,
        { status: string; transport?: string; error?: string | null; last_health_at?: string }
      >;
    } | null;
    toolResults?: Record<string, { status: "ok" | "error" | "cancelled"; at: string }>;
    error?: string;
  }>;
  /** 仅 npm 全局更新；返回是否确有版本变化（用于避免无谓提示刷新界面） */
  claudeCodeCliUpdate: () => Promise<{
    ok: boolean;
    actuallyUpdated?: boolean;
    command?: string;
    method?: string;
    versionBefore?: string;
    versionAfter?: string;
    stdout?: string;
    stderr?: string;
    combined?: string;
  }>;
  workbenchGitStatus: () => Promise<{
    ok: boolean;
    repoRoot?: string;
    branch?: string;
    dirty?: boolean;
    dirtySummary?: string;
    upstreamUrl?: string;
    personalUrl?: string;
    personalBranch?: string;
    personalDirty?: boolean;
    personalDirtySummary?: string;
    originUrl?: string;
    gitUserName?: string;
    gitUserEmail?: string;
    remotes?: { name: string; url: string }[];
    pullMode?: string;
    syncScopeNote?: string;
    workspacePath?: string;
    defaultPushReason?: string;
    error?: string;
  }>;
  workbenchGitCheckUpstream: (payload?: { upstreamGithubRepo?: string }) => Promise<{
    ok: boolean;
    hasUpdates?: boolean;
    upstreamRef?: string;
    upstreamSha?: string;
    headLine?: string;
    lastSyncSha?: string | null;
    message?: string;
    error?: string;
  }>;
  workbenchGitPullUpstream: (payload?: { upstreamGithubRepo?: string }) => Promise<{
    ok: boolean;
    branch?: string;
    headLine?: string;
    upstreamUrl?: string;
    upstreamRef?: string;
    syncedPaths?: string[];
    failedPaths?: { path: string; error?: string }[];
    pathScoped?: boolean;
    combined?: string;
    error?: string;
    dirty?: boolean;
    conflict?: boolean;
  }>;
  workbenchGitPullPersonal: (payload?: { personalGithubRepo?: string }) => Promise<{
    ok: boolean;
    branch?: string;
    headLine?: string;
    personalUrl?: string;
    originRef?: string;
    fullSync?: boolean;
    deployed?: {
      ok?: boolean;
      summary?: string;
      error?: string;
    };
    combined?: string;
    error?: string;
    dirty?: boolean;
    conflict?: boolean;
  }>;
  workbenchGitDeployPersonal: (payload?: { overwrite?: boolean }) => Promise<{
    ok: boolean;
    summary?: string;
    combined?: string;
    error?: string;
  }>;
  workbenchGitPushPersonal: (payload?: {
    clearPersonalConfig?: boolean;
    reason?: string;
    message?: string;
    personalGithubRepo?: string;
  }) => Promise<{
    ok: boolean;
    pushed?: boolean;
    nothingToCommit?: boolean;
    clearedConfig?: boolean;
    branch?: string;
    personalUrl?: string;
    combined?: string;
    error?: string;
    committed?: boolean;
  }>;
  workbenchGitCommitBranch: (payload: { reason: string }) => Promise<{
    ok: boolean;
    committed: boolean;
    branch?: string;
    commitHash?: string;
    combined?: string;
    error?: string;
  }>;
  workbenchGitSaveGithubSettings: (body: {
    personalGithubRepo?: string;
    gitUserName?: string;
    gitUserEmail?: string;
    upstreamGithubRepo?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  claudeCodeRunChainStep?: (payload: {
    step: { agentName: string; taskId?: string; instruction: string; mcps?: string[] };
  }) => Promise<{
    ok: boolean;
    output?: string;
    error?: string | null;
    agentTurn?: import("@/lib/agent-turn-meta").AgentTurnMeta;
  }>;
  getLocalWallClock: () => Promise<{ ok?: boolean; full?: string }>;
  orchestrationLoadChain: () => Promise<{
    ok: boolean;
    state?: OrchestrationState;
    error?: string;
  }>;
  orchestrationAdvanceChain: () => Promise<{
    ok: boolean;
    state?: OrchestrationState;
    error?: string;
  }>;
  /** 写入 .claudecode/orchestration/active-chain.json，并将 currentIndex 置 0 */
  orchestrationSaveChain?: (payload: {
    state: OrchestrationState & { steps: NonNullable<OrchestrationState["steps"]> };
  }) => Promise<{
    ok: boolean;
    path?: string | null;
    state?: OrchestrationState | null;
    error?: string | null;
  }>;
  /** 删除 active-chain.json，清空当前任务链 */
  orchestrationClearChain?: () => Promise<{ ok: boolean; error?: string | null }>;
  orchestrationListChains?: () => Promise<{
    ok: boolean;
    items?: SavedChainSummary[];
    activeChainId?: string | null;
    error?: string | null;
  }>;
  orchestrationEnsureOfficialChains?: (payload: {
    items: {
      templateId: string;
      name: string;
      description?: string;
      category?: SavedChainSummary["category"];
      steps: NonNullable<OrchestrationState["steps"]>;
    }[];
  }) => Promise<{ ok: boolean; synced?: number; error?: string | null }>;
  orchestrationListChainsForAgent?: (agentStem: string) => Promise<{
    ok: boolean;
    items?: SavedChainSummary[];
    error?: string | null;
  }>;
  orchestrationGetChain?: (
    id: string,
  ) => Promise<{ ok: boolean; chain?: SavedChainDetail | null; error?: string | null }>;
  orchestrationCreateChain?: (payload: {
    name: string;
    description?: string;
    category?: SavedChainSummary["category"];
    templateId?: string | null;
    enabled?: boolean;
    state: OrchestrationState & { steps: NonNullable<OrchestrationState["steps"]> };
  }) => Promise<{ ok: boolean; chain?: SavedChainDetail | null; error?: string | null }>;
  orchestrationUpdateChain?: (payload: {
    id: string;
    name?: string;
    description?: string;
    enabled?: boolean;
    state?: OrchestrationState & { steps: NonNullable<OrchestrationState["steps"]> };
  }) => Promise<{ ok: boolean; chain?: SavedChainDetail | null; error?: string | null }>;
  orchestrationDeleteChain?: (id: string) => Promise<{ ok: boolean; error?: string | null }>;
  orchestrationActivateChain?: (
    id: string,
  ) => Promise<{ ok: boolean; state?: OrchestrationState | null; error?: string | null }>;
  orchestrationToggleChainEnabled?: (payload: {
    id: string;
    enabled: boolean;
  }) => Promise<{ ok: boolean; chain?: SavedChainDetail | null; error?: string | null }>;
  /** 在 Bridge 服务端后台跑链（切换页签不中断）；所有入口统一走这里 */
  orchestrationStartChainRun?: (payload?: {
    pinnedSessionId?: string;
    resumeOnly?: boolean;
    /** 运行输入：按链声明的 inputSchema 传值 */
    inputs?: Record<string, string>;
    /** 入口标识，用于服务端审计与状态广播 */
    source?: string;
    /** 自动分发：用户在预览里确认的计划（服务端会再次校验） */
    plan?: ChainRunPlanStep[];
    /** 自动分发：没有现成计划时由服务端现场生成（聊天等无预览入口使用） */
    autoPlan?: boolean;
    /** 自动分发：强制重新生成计划，不复用上一次 run 的计划 */
    replan?: boolean;
  }) => Promise<{
    ok: boolean;
    started?: boolean;
    completed?: boolean;
    error?: string | null;
    missingInputs?: string[];
  }>;
  /** 自动分发：生成计划供预览/编辑，确认后才写入本次 run 并执行 */
  orchestrationPlanChainRun?: (payload?: {
    pinnedSessionId?: string;
    inputs?: Record<string, string>;
    source?: string;
    /** 固定链：按 taskId+Agent 复用已通过步骤的检查点 */
    reuseCompleted?: boolean;
  }) => Promise<{
    ok: boolean;
    steps?: ChainRunPlanStep[];
    pinnedSessionId?: string;
    inputs?: Record<string, string>;
    model?: string | null;
    warnings?: string[];
    error?: string | null;
    missingInputs?: string[];
  }>;
  orchestrationStopChainRun?: () => Promise<{ ok: boolean }>;
  orchestrationGetChainRunStatus?: () => Promise<{
    ok: boolean;
    running?: boolean;
    stopRequested?: boolean;
    pinnedSessionId?: string | null;
    lastError?: string | null;
    source?: string | null;
    activeChainId?: string | null;
  }>;
  /** 最近链运行归档摘要（服务端 .claudecode/orchestration/chain-runs/） */
  orchestrationListChainRuns?: (payload: { chainId: string; limit?: number }) => Promise<{
    ok: boolean;
    items?: Array<{
      runId: string;
      chainId: string;
      chainName: string;
      startedAt: string | null;
      endedAt: string | null;
      status: string;
      stepCount: number;
      passedCount: number;
      failedCount: number;
    }>;
    error?: string | null;
  }>;
  orchestrationGetChainRun?: (payload: { chainId: string; runId: string }) => Promise<{
    ok: boolean;
    run?: {
      version?: number;
      runId: string;
      chainId: string;
      chainName: string;
      startedAt: string;
      endedAt: string;
      status: string;
      inputs?: Record<string, string>;
      steps?: Array<{
        taskId: string;
        agentName: string;
        instruction: string;
        skills?: string[];
        mcps?: string[];
        model?: string;
        status: string;
        evidence?: string;
        artifacts?: string[];
        durationMs?: number;
        error?: string;
        phase?: string;
      }>;
      source?: string;
      lastError?: string;
      runSessionId?: string;
      runWorkspace?: string;
    } | null;
    error?: string | null;
  }>;
  onOrchestrationChainStatus?: (fn: (detail: Record<string, unknown>) => void) => () => void;
  /** delegation-v1：解析 JSON → 顺序执行子 Agent → 可选汇总（真实 Multi-Agent Runtime，非纯 prompt） */
  /** 当前嵌入的 agent-os-runtime 版本号（主进程 require） */
  agentOsRuntimeVersion?: () => Promise<{ ok: boolean; version?: string; error?: string }>;
  agentOsMetaAnalyze?: () => Promise<Record<string, unknown>>;
  agentOsWorkflowRun?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  agentOsQualityReport?: () => Promise<{ ok?: boolean; report?: string; error?: string }>;
  multiAgentExecuteDelegation?: (payload: {
    rawText?: string;
    delegation?: Record<string, unknown>;
    orchestratorModel?: string;
  }) => Promise<{
    ok: boolean;
    error?: string | null;
    stepResults?: Array<{
      agentName: string;
      taskId: string;
      ok: boolean;
      output: string;
      error: string | null;
      agentTurn?: import("@/lib/agent-turn-meta").AgentTurnMeta;
    }>;
    synthesis?: {
      ok: boolean;
      agentName: string;
      output: string;
      error: string | null;
      agentTurn?: import("@/lib/agent-turn-meta").AgentTurnMeta;
    } | null;
  }>;
  multiAgentExecuteParallel?: (payload: {
    runId?: string;
    sessionId?: string;
    workspacePath?: string;
    resume?: boolean;
    agents: string[];
    task: string;
    modelId?: string;
    needSynthesis?: boolean;
    synthesisStem?: string;
  }) => Promise<{
    ok: boolean;
    status?: "succeeded" | "partial" | "failed";
    error?: string | null;
    outputs?: Array<{
      agentName: string;
      ok: boolean;
      output: string;
      error: string | null;
      writtenPaths?: string[];
      deferredWrites?: { path: string; content: string }[];
      agentTurn?: import("@/lib/agent-turn-meta").AgentTurnMeta;
    }>;
    synthesis?: {
      ok: boolean;
      output: string;
      error: string | null;
      agentTurn?: import("@/lib/agent-turn-meta").AgentTurnMeta;
    } | null;
    totalElapsed?: number;
  }>;
  memoryAppendEvent: (payload: Record<string, unknown>) => Promise<unknown>;
  onChatSessionsChanged: (fn: (detail: Record<string, unknown>) => void) => () => void;
  onChatSettingsChanged?: (fn: () => void) => () => void;
  /** MCP 健康快照变更（启动探活 / 手动检查后） */
  onMcpHealthChanged?: (fn: () => void) => () => void;
  onSchedulerToast: (fn: (data: { title?: string; body?: string }) => void) => () => void;
  onScheduledTasksChanged: (fn: (data: { tasks?: ScheduledTask[] }) => void) => () => void;
  onAgentExecChanged: (
    fn: (data: { date?: string; stem?: string; status?: string }) => void,
  ) => () => void;
  scheduledTasksGet: () => Promise<{ ok: boolean; tasks?: ScheduledTask[]; error?: string }>;
  scheduledTasksSave: (
    tasks: ScheduledTask[],
  ) => Promise<{ ok: boolean; tasks?: ScheduledTask[]; error?: string }>;
  scheduledTasksRunNow: (taskId: string) => Promise<{ ok: boolean; error?: string }>;
  logsReadTail: (opts: {
    maxLines?: number;
    maxBytes?: number;
    source?:
      | "app"
      | "agentTurns"
      | "claudeEvents"
      | "claudeDebugLatest"
      | "claudeHistoryJsonl"
      | "claudeLibraryLogs";
  }) => Promise<{ ok: boolean; content: string; lines?: number; error?: string }>;
  logsOverviewSnapshot: () => Promise<{
    ok: boolean;
    appHighlight?: string;
    eventsHighlight?: string;
    error?: string;
  }>;
  logsClear: () => Promise<{ ok: boolean; error?: string }>;
  /** 回合审计等：追加一条应用日志 */
  logsAppend: (opts: {
    message: string;
    level?: string;
    source?: string;
    meta?: unknown;
  }) => Promise<{ ok: boolean; error?: string }>;
  agentDailyReportsListDates: () => Promise<{ ok: boolean; dates?: string[]; error?: string }>;
  agentDailyReportsListAgents: (
    date: string,
  ) => Promise<{ ok: boolean; date?: string; stems?: string[]; error?: string }>;
  agentDailyReportsListAgentRegistry: (date: string) => Promise<{
    ok: boolean;
    date?: string;
    agents?: AgentExecRegistryEntry[];
    error?: string;
  }>;
  agentDailyReportsGet: (payload: { date: string; stem: string }) => Promise<{
    ok: boolean;
    date?: string;
    stem?: string;
    content?: string;
    missing?: boolean;
    error?: string;
  }>;
  agentDailyReportsSave: (payload: {
    date: string;
    stem: string;
    content: string;
  }) => Promise<{ ok: boolean; date?: string; stem?: string; error?: string }>;
  agentDailyReportsBuildFromEvents: (payload: {
    date: string;
    stem: string;
  }) => Promise<{ ok: boolean; date?: string; stem?: string; error?: string }>;
  agentDailyReportsGenerate: (payload: {
    date: string;
    stem: string;
  }) => Promise<{ ok: boolean; date?: string; stem?: string; error?: string }>;
  dailyReportsList: () => Promise<{ ok: boolean; files?: string[]; error?: string }>;
  dailyReportsGet: (
    date: string,
  ) => Promise<{ ok: boolean; date?: string; content?: string; missing?: boolean; error?: string }>;
  dailyReportsSave: (payload: {
    date: string;
    content: string;
  }) => Promise<{ ok: boolean; date?: string; error?: string }>;
  dailyReportsTemplate: () => Promise<{ ok: boolean; content?: string; error?: string }>;
  claudeMemoryTodayEventsSummary: (date: string) => Promise<{
    ok: boolean;
    markdown?: string;
    count?: number;
    error?: string;
  }>;
  claudeLogsBundleMarkdown: (opts: {
    maxLinesPerSection?: number;
  }) => Promise<{ ok: boolean; markdown?: string; error?: string }>;
  /** 按 Agent 主文件名（stem）聚合应用日志与 memory/events.jsonl 中的相关记录 */
  readAgentExecutionLog: (
    agentStem: string,
  ) => Promise<{ ok: boolean; content?: string; error?: string }>;
  readClaudeAgentMarkdown: (
    basename: string,
  ) => Promise<{ ok: boolean; content: string | null; error: string | null }>;
  readClaudeSkillMarkdown: (
    basename: string,
  ) => Promise<{ ok: boolean; content: string | null; error: string | null }>;
  saveClaudeSkillMarkdown?: (body: {
    basename: string;
    content: string;
    createOnly?: boolean;
  }) => Promise<{ ok: boolean; basename?: string; path?: string; error?: string }>;
  /** 从 GitHub（anthropics/skills 等）下载 Skill 并写入 ~/.claude/skills/，同步 Agent frontmatter */
  syncAgentSkillsFromGithub?: (body?: {
    agentStem?: string;
    agentBasename?: string;
    allAgents?: boolean;
    onlyMissing?: boolean;
    overwrite?: boolean;
  }) => Promise<{
    ok: boolean;
    summary?: string;
    agents?: number;
    downloaded?: { stem: string; source?: string; action?: string }[];
    templated?: { stem: string; error?: string; action?: string }[];
    skipped?: { stem: string; action?: string }[];
    failed?: { stem: string; error?: string; action?: string }[];
    agentResults?: {
      agentStem: string;
      basename?: string;
      ok: boolean;
      skillStems?: string[];
      tools?: string[];
      error?: string;
    }[];
    error?: string;
  }>;
  readClaudeDotfileMarkdown: (
    basename: string,
  ) => Promise<{ ok: boolean; content: string | null; error: string | null }>;
  /** 扫描 ~/.claude/agents 下 .md（含 sanshengliubu 子目录中与根不重名的文件） */
  listClaudeAgentMarkdown: () => Promise<{
    ok: boolean;
    items?: {
      basename: string;
      source: "root" | "sanshengliubu";
      stem: string;
      description: string;
      /** 界面展示用中文名；执行仍用 stem / basename */
      displayName: string;
      name?: string;
      nameZh?: string;
      heading?: string;
      /** frontmatter `category: 项目|通用|实验` */
      category?: "项目" | "通用" | "实验";
      /** frontmatter `skills:` 关联的 Skill 文件 stem */
      skills?: string[];
      /** 服务端统一解析：frontmatter 优先，否则预设兜底 */
      resolvedSkills?: string[];
      tools?: string[];
      skillSource?: "frontmatter" | "preset" | "stem" | string;
      /** frontmatter `mcps:` 推荐 MCP 服务名 */
      mcps?: string[];
      /** frontmatter：缺省 true；`disabled: true` / `enabled: false` → false */
      enabled?: boolean;
    }[];
    error?: string | null;
  }>;
  /** 在访达/资源管理器中打开 ~/.claude/agents 或 ~/.claude/skills（不存在则创建目录） */
  openClaudeUserSubdir: (
    which: "agents" | "skills",
  ) => Promise<{ ok: boolean; path?: string; error?: string }>;
  /** 在 ~/.claude/agents 新建 Agent Markdown（stem 不含 .md；空串则自动生成文件名） */
  createClaudeAgentMarkdown: (stem?: string) => Promise<{
    ok: boolean;
    stem?: string;
    basename?: string;
    fullPath?: string;
    error?: string;
  }>;
  saveClaudeAgentMarkdown?: (body: {
    basename: string;
    content: string;
    createOnly?: boolean;
  }) => Promise<{ ok: boolean; basename?: string; path?: string; error?: string }>;
  /** 写入 Agent frontmatter `disabled`（启用则去掉字段） */
  setClaudeAgentMarkdownEnabled?: (body: { basename: string; enabled: boolean }) => Promise<{
    ok: boolean;
    basename?: string;
    path?: string;
    enabled?: boolean;
    error?: string;
  }>;
  /** 用系统默认应用打开 ~/.claude/agents 下的 .md */
  openClaudeAgentMarkdownFile: (basename: string) => Promise<{ ok: boolean; error?: string }>;
  /** 扫描 ~/.claude/skills 与工作区 .claude/skills 下平铺 .md */
  listClaudeSkillMarkdown: () => Promise<{
    ok: boolean;
    items?: {
      basename: string;
      source: "user" | "project";
      stem: string;
      description: string;
      displayName: string;
      name?: string;
      nameZh?: string;
      heading?: string;
      category?: "项目" | "通用" | "实验";
      enabled?: boolean;
    }[];
    error?: string | null;
  }>;
  setClaudeSkillMarkdownEnabled?: (body: { basename: string; enabled: boolean }) => Promise<{
    ok: boolean;
    basename?: string;
    path?: string;
    enabled?: boolean;
    error?: string;
  }>;
  /** 读取 ~/.claude/mcp.json 或 settings.json（标准 JSON） */
  readClaudeConfigJson: (name: "mcp.json" | "settings.json") => Promise<{
    ok: boolean;
    data?: unknown;
    raw?: string | null;
    missing?: boolean;
    path?: string;
    repaired?: boolean;
    repairs?: string[];
    homeDir?: string;
    error?: string | null;
  }>;
  /** Bridge 内置 MCP 预设的实际启动命令（如 sanshengliubu） */
  bundledMcpCommandLines?: () => Promise<{
    ok: boolean;
    lines?: Record<string, string>;
    error?: string | null;
  }>;
  /** 写入/更新 mcpServers 条目（遵循设置中的 MCP 配置文件路径） */
  upsertClaudeMcpServer: (payload: {
    name: string;
    transport?: "stdio" | "http" | "sse";
    command?: string;
    args?: string[];
    url?: string;
    env?: Record<string, string>;
  }) => Promise<{ ok: boolean; path?: string; name?: string; error?: string | null }>;
  removeClaudeMcpServer: (
    name: string,
  ) => Promise<{ ok: boolean; path?: string; error?: string | null }>;
  setClaudeMcpServerEnabled: (payload: { name: string; enabled: boolean }) => Promise<{
    ok: boolean;
    path?: string;
    name?: string;
    enabled?: boolean;
    error?: string | null;
  }>;
  /** 探测当前工作区 .mcp.json 是否含服务器（不写入） */
  peekWorkspaceMcp?: () => Promise<{
    ok: boolean;
    present?: boolean;
    count?: number;
    names?: string[];
    path?: string | null;
    error?: string | null;
  }>;
  /** 显式导入工作区 .mcp.json → 本机 MCP 配置 */
  importWorkspaceMcp?: () => Promise<{
    ok: boolean;
    imported?: number;
    path?: string | null;
    reason?: string;
    error?: string | null;
  }>;
  getOpenclawGatewayToken: () => Promise<{
    ok: boolean;
    token?: string;
    error?: string | null;
  }>;
  logout: () => Promise<{ ok: boolean; cleared?: string[]; error?: string | null }>;

  /** 环境与依赖部署检查 */
  envDeployCheck?: () => Promise<{
    ok: boolean;
    /** 打包版内置依赖，检查/安装会直接返回说明 */
    packaged?: boolean;
    message?: string;
    checks: Array<{
      id: string;
      label: string;
      status: "ok" | "warn" | "error";
      detail: string;
      hint: string;
    }>;
    summary: { total: number; ok: number; warn: number; error: number };
    projectRoot: string;
  }>;

  /** 安装缺失依赖 */
  envDeployInstall?: () => Promise<{
    ok: boolean;
    packaged?: boolean;
    message?: string;
    summary?: string;
    logs: string[];
    recheck?: Array<{
      id: string;
      label: string;
      status: "ok" | "warn" | "error";
      detail: string;
      hint: string;
    }>;
    error?: string;
  }>;

  /** 部署后构建验证 */
  envDeployVerify?: () => Promise<{
    ok: boolean;
    logs: string[];
    error?: string;
  }>;

  /** 自动更新：手动检查（manual 默认 true） */
  checkForUpdates?: (opts?: { manual?: boolean }) => Promise<UpdateStatus>;
  /** 自动更新：当前状态快照 */
  getUpdateStatus?: () => Promise<UpdateStatus>;
  /** 重启并安装已下载的更新 */
  installUpdate?: () => Promise<{ ok: boolean }>;
  /** 打开最新版本下载页（未签名/安装失败时的兜底） */
  openUpdateReleases?: () => Promise<boolean>;
  /** 订阅更新状态变化，返回取消订阅函数 */
  onUpdateStatus?: (fn: (status: UpdateStatus) => void) => () => void;
};

export type UpdateState =
  | "disabled"
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "downloaded"
  | "up-to-date"
  | "error";

export type UpdateStatus = {
  state: UpdateState;
  currentVersion: string;
  version?: string;
  progress?: {
    percent: number;
    transferred: number;
    total: number;
    bytesPerSecond: number;
  };
  error?: string;
  checkedAt?: number;
  manual?: boolean;
  disabledReason?: string;
  releasesUrl?: string;
};

declare global {
  interface Window {
    desktop?: DesktopApi;
  }
}

export {};
