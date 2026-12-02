type FailureChannel = "本机编排" | "Host" | "MCP" | "连接" | "工作区";

export type AgentFailureKind =
  | "connection"
  | "model-capability"
  | "tool-protocol"
  | "edit-conflict"
  | "workspace-permission"
  | "checkpoint"
  | "verification"
  | "verification-unavailable"
  | "tool-turn-limit"
  | "budget-limit"
  | "model-timeout"
  | "no-progress";

export function classifyAgentFailure(
  error: string,
  errorType?: string,
): {
  kind: AgentFailureKind;
  label: string;
  action: string;
} {
  const err = String(error || "");
  const typed = String(errorType || "").trim();
  if (
    typed === "verification-unavailable" ||
    /verification-unavailable|测试环境的 Python 无法执行|请修复该虚拟环境|No module named pytest|尚未运行可用的验证命令|Python 无法执行[（(].*\.venv/i.test(
      err,
    )
  ) {
    return {
      kind: "verification-unavailable",
      label: "验证环境不可用",
      action:
        "修复项目虚拟环境或安装测试依赖后，从已保存检查点继续；已写入改动可审阅或撤销。这不是连接或鉴权问题。",
    };
  }
  if (
    typed === "no-progress" ||
    /没有新的执行证据|确认不存在的路径|no-progress|执行已暂停/i.test(err)
  ) {
    return {
      kind: "no-progress",
      label: "执行无新进展",
      action:
        "用 code_search/glob（或已连接的 mcp__ 只读工具）定位真实路径后，从已保存待办与检查点继续；不要重复读取已确认不存在的路径。",
    };
  }
  if (typed === "model-timeout") {
    return {
      kind: "model-timeout",
      label: "模型响应超时",
      action:
        "已保留当前 Todo、工具结果与文件状态，可继续同一任务。等待首个 HTTP 响应和响应流停止输出都有各自的时限。",
    };
  }
  if (typed === "tool-turn-limit" || /达到工具轮次上限|tool-turn-limit/i.test(err)) {
    return {
      kind: "tool-turn-limit",
      label: "工具轮次已用完",
      action: "可在原会话继续未完成的任务，已记录的执行过程可在本条查看。",
    };
  }
  if (
    /工作区写入权限检查失败|atomic write failed:\s*(?:EPERM|EACCES)|operation not permitted/i.test(
      err,
    )
  ) {
    return {
      kind: "workspace-permission",
      label: "工作区写入权限不足",
      action:
        "从有权访问该工作区的桌面应用或终端启动项目，然后重新执行；不要修改文件内容规避权限错误。",
    };
  }
  if (/工作区检查点|可撤销快照上限|不可完整回滚/.test(err)) {
    return {
      kind: "checkpoint",
      label: "工作区写入检查失败",
      action: "按本次目标文件建立增量快照后重试，不应扩大全工作区快照上限。",
    };
  }
  if (/token 上限|费用.*上限|budget-limit/i.test(err)) {
    return {
      kind: "budget-limit",
      label: "预算或轮次限制",
      action: "提高本轮护栏、缩小任务，或使用 Auto 重试。",
    };
  }
  if (
    /本地模型响应超时|model-timeout|Connect timeout|Stream idle timeout|连接超时|空闲超时|响应超时|超时|timeout|timed\s*out|TimeoutError/i.test(
      err,
    )
  ) {
    return {
      kind: "model-timeout",
      label: "模型响应超时",
      action:
        "已保留当前 Todo、工具结果与文件状态，可继续同一任务。等待首个 HTTP 响应和响应流停止输出都有各自的时限。",
    };
  }
  if (/验证失败|测试失败|test.*fail|diagnostics|lint.*fail/i.test(err)) {
    return {
      kind: "verification",
      label: "验证失败",
      action: "查看真实测试输出后继续，已成功写入的改动可审阅或撤销。",
    };
  }
  if (/编辑失败|冲突|覆盖|重新读取|回滚|恢复.*失败|未产生任何文件修改/i.test(err)) {
    return {
      kind: "edit-conflict",
      label: "编辑或回滚冲突",
      action: "先重新读取真实文件；若文件已被外部修改，确认后再重试。",
    };
  }
  if (/schema|argument|tool_calls|function|工具.*参数|工具协议|JSON.*工具/i.test(err)) {
    return {
      kind: "tool-protocol",
      label: "工具协议错误",
      action: "使用 Auto 或换支持原生工具调用的模型重试。",
    };
  }
  if (
    /不支持 tools|toolsUnsupported|tool_choice|未声明工具调用支持|模型.*不可用|未安装.*模型/i.test(
      err,
    )
  ) {
    return {
      kind: "model-capability",
      label: "模型能力不匹配",
      action: "选择已安装且支持 tools 的模型，或使用 Auto 重试。",
    };
  }
  return {
    kind: "connection",
    label: "连接或鉴权失败",
    action: "检查服务、API Key 与额度后重试。",
  };
}

function detectChannels(err: string): FailureChannel[] {
  if (
    /工作区写入权限检查失败|atomic write failed:\s*(?:EPERM|EACCES)|operation not permitted/i.test(
      err,
    )
  ) {
    return ["工作区"];
  }
  if (/工作区检查点|可撤销快照上限|不可完整回滚/.test(err)) {
    return ["工作区"];
  }
  const ch = new Set<FailureChannel>();
  if (
    /本地 MCP|localOrchestration|local-mcp|mcp\.json|MCP 编排|【MCP】|需 MCP 通道|禁止静默 Host|Ollama.*tools|带 tools/i.test(
      err,
    )
  ) {
    ch.add("MCP");
  }
  if (
    /本机编排|本地模型|Ollama|11434|不会改走直聊|localOrchestration/i.test(err) &&
    !ch.has("MCP")
  ) {
    ch.add("本机编排");
  }
  if (/Host Agent|Host：|preload|工具环不可用|host-agent/i.test(err)) {
    ch.add("Host");
  }
  if (
    /Ollama|11434|连接失败|API Key|401|403|鉴权|配额|429|不支持 tools|toolsUnsupported|未输出可用正文|thinking|实测返回 HTTP 400/i.test(
      err,
    )
  ) {
    ch.add("连接");
  }
  if (/未选择工作区/i.test(err)) {
    ch.add("工作区");
  }
  return [...ch];
}

/** 实测 schema 拒收（本机已连通），勿再提示「启动 Ollama」 */
function isMeasuredToolsSchemaReject(err: string): boolean {
  return /实测返回 HTTP 400|Value looks like object, but can't find closing/i.test(err);
}

const NON_CONNECTION_KINDS = new Set<AgentFailureKind>([
  "checkpoint",
  "model-timeout",
  "tool-turn-limit",
  "budget-limit",
  "verification",
  "verification-unavailable",
  "no-progress",
  "workspace-permission",
]);

/** Agent 工具环失败：标注失败通道并附可行动下一步（Claude CLI 已移除，禁止再提示安装） */
export function enrichAgentFailureHint(error: string, errorType?: string): string {
  const err = String(error || "").trim();
  if (!err) return "请求失败：未知错误";

  const failureText = err.replace(/[（(]已试[：:][^）)]*[）)]\s*$/, "");
  const failure = classifyAgentFailure(failureText, errorType);
  const channels =
    failure.kind === "verification-unavailable" || failure.kind === "verification"
      ? (["工作区"] as FailureChannel[])
      : detectChannels(failureText);
  const tips: string[] = [];
  const gateAlreadyHasMcpAction =
    /请修复本机编排或 MCP|健康检查异常的服务器请先停用|禁止静默 Host 回落/i.test(err);

  if (
    !gateAlreadyHasMcpAction &&
    (channels.includes("MCP") ||
      /本地 MCP|localOrchestration|local-mcp|【MCP】|需 MCP 通道|不会改走直聊/i.test(err))
  ) {
    tips.push(
      "【MCP】修复本机编排或 MCP 服务器；健康检查异常的服务器请先停用。成功调用工具的回合应有工具结果正文",
    );
  }
  if (/未输出可用正文|只返回了 thinking/i.test(err)) {
    tips.push("【本机】在终端对同一模型试 `ollama run <模型>`；或换非 thinking 模型后重试");
  } else if (
    !NON_CONNECTION_KINDS.has(failure.kind) &&
    !isMeasuredToolsSchemaReject(failureText) &&
    /Ollama|11434|连接失败/i.test(failureText) &&
    !/超时|timeout|timed\s*out|TimeoutError|空闲超时|连接超时/i.test(err)
  ) {
    tips.push("【连接】启动本机 Ollama（默认 11434），确认模型已 pull，或改用已配置的云端模型");
  }
  if (
    !NON_CONNECTION_KINDS.has(failure.kind) &&
    /不支持 tools|toolsUnsupported|tool_choice|HTTP 400.*tools|带 tools|实测返回 HTTP 400/i.test(
      err,
    )
  ) {
    tips.push(
      "【连接】此回合需要工具时，请从已配置池中选择能力检测标记为支持 tools 的模型；纯问答应走直聊",
    );
  }
  if (/未选择工作区/i.test(err)) {
    tips.push("【工作区】先在工作区选择项目根目录");
  }
  if (/Host Agent 接口不可用|preload/i.test(err)) {
    tips.push("【Host】完全退出并重启桌面应用；Host 回落无 MCP（气泡标 Host）");
  } else if (/Host：/i.test(err)) {
    tips.push("【Host】无 MCP 保底路径；需要 MCP 时请保证本机编排成功");
  }
  if (/API Key|401|403|鉴权|配额|429/i.test(err)) {
    tips.push("【连接】检查模型供应商密钥与额度");
  }

  let head = err.startsWith("请求失败：") ? err : `请求失败：${err}`;
  if (/Agent 工具环不可用/i.test(err) && !/本机|Host|本地/.test(err.slice(0, 40))) {
    head = head.replace(/^请求失败：Agent 工具环不可用/, "请求失败：工具环不可用（本机编排）");
  }

  const tag = `类型：${failure.label}\n${channels.length > 0 ? `通道：${channels.join(" · ")}\n` : ""}`;
  if (!tips.some((tip) => tip.includes(failure.action))) tips.push(`【处理】${failure.action}`);

  return `${tag}${head}${tips.length ? `\n${tips.map((t) => `· ${t}`).join("\n")}` : ""}`;
}

export type AgentFailureDisplay = {
  /** 失败归类短标题（原「类型：」行），无归类时为 null */
  title: string | null;
  /** 面向用户的正文：去掉内部通道、已试模型与提示前缀 */
  detail: string;
  /** 可执行的下一步（原「【处理】」行），无则为 null */
  hint: string | null;
};

const TRIED_MODELS_SUFFIX = /\s*[（(]已试[：:][^）)]*[）)]\s*$/;

/**
 * 把存储用的失败文案拆成展示结构（对齐 Cursor：标题 + 弱化详情 + 操作）。
 * 存储文本保留类型/通道/已试模型等内部信息，展示时只取用户可读的部分。
 */
export function splitAgentFailureForDisplay(raw: string): AgentFailureDisplay {
  const text = String(raw || "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!text) return { title: null, detail: "", hint: null };
  let title: string | null = null;
  let hint: string | null = null;
  const detailLines: string[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(TRIED_MODELS_SUFFIX, "").trim();
    if (!line) continue;
    const typeHit = line.match(/^类型[：:]\s*(.+)$/);
    if (typeHit) {
      if (!title) title = typeHit[1].trim();
      continue;
    }
    // 通道/已试模型属于内部排障信息，不出现在聊天正文里
    if (/^通道[：:]/.test(line)) continue;
    const tipHit = line.match(/^[·•]\s*【([^】]+)】\s*(.*)$/);
    if (tipHit) {
      const body = tipHit[2].trim();
      if (!body) continue;
      if (tipHit[1] === "处理") {
        if (!hint) hint = body;
        continue;
      }
      detailLines.push(body);
      continue;
    }
    detailLines.push(line.replace(/^[·•]\s*/, "").replace(/^请求失败[：:]\s*/, ""));
  }
  const detail = detailLines.join("\n").trim();
  if (!detail && !title && !hint) return { title: null, detail: text, hint: null };
  return { title, detail, hint };
}

/**
 * 失败横幅已承载进度摘要时，去掉正文末尾的合成失败段，避免同一信息渲染两次
 * （对齐 Cursor：失败回合只展示一次错误说明）。
 */
export function stripSyntheticFailureSummary(content: string): string {
  const text = String(content || "").trim();
  if (!text) return text;
  const parts = text.split(/\n{2,}/);
  while (parts.length && /^执行未完成。/.test(parts[parts.length - 1].trim())) parts.pop();
  return parts.join("\n\n").trim();
}
