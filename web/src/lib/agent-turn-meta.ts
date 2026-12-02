/** 从会话历史提取最近一轮 Agent 写盘/验证元数据，供续跑注入 */

import type { AgentFilePatch } from "@/lib/agent-file-patch";
import type { StreamAgentEvent } from "@/lib/stream-agent-events";
import type { ComposerTurnFooterSnapshot } from "@/lib/workbench-composer-turn-footer";

export type { AgentFilePatch };

export type AgentProposal = {
  id: string;
  objective: string;
  steps: { id: string; title: string; acceptance: string; evidencePaths: string[] }[];
};

export type AgentVerification = {
  status: "not-run" | "pending" | "passed" | "failed" | "unavailable";
  tool?: string;
  command?: string;
  detected?: string;
  exitCode?: number;
  output?: string;
};

export type AgentExecutionProgress = {
  phase:
    | "assessing"
    | "planning"
    | "applying"
    | "verifying"
    | "reporting"
    | "running-tool"
    | "completed"
    | "paused";
  verification?: AgentVerification;
  previousVerification?: AgentVerification;
  stopReason?: { code: string; message: string } | null;
  checkpointId?: string;
  planId?: string;
  originalIntent?: AgentTurnMeta["originalIntent"];
  interactionMode?: "ask" | "plan" | "agent";
  requiresWrite?: boolean;
  taskPrompt?: string;
  readOnly?: boolean;
};

export type AgentTurnMeta = {
  /** 最终答复的动作与验证只读取结构化执行记录。 */
  structuredResult?: true;
  /** 可恢复失败沿用的 Host 持久化运行标识。 */
  requestId?: string;
  status?: "succeeded" | "incomplete";
  originalIntent?: "write" | "readonly" | "chat";
  requiresWrite?: boolean;
  taskPrompt?: string;
  /** 结构化失败类型；仅用于恢复判定，不从错误文案猜测。 */
  errorType?: string;
  /** 只有 Host 明确声明可恢复时，续作才复用 requestId。 */
  retryable?: boolean;
  writtenPaths?: string[];
  /** 文件已处于目标内容，经过精确唯一匹配确认，未重复写盘。 */
  alreadyAppliedPaths?: string[];
  /** 写前/写后补丁（气泡 Diff / Undo 快照回源） */
  filePatches?: AgentFilePatch[];
  /** Host 持久化事务检查点，供编辑/新建/移动/删除统一 Undo。 */
  checkpointId?: string;
  proposal?: AgentProposal;
  planId?: string;
  execution?: AgentExecutionProgress;
  verified?: boolean;
  /** Host todo_write 的最终任务状态；随会话保存，供切换模型后续跑与进度展示。 */
  todos?: AgentTodoItem[];
  /** 回合结束时冻结的底栏（方案 / 终端命令 / 本轮文件），不随下一轮活动摘要被覆盖 */
  turnFooter?: ComposerTurnFooterSnapshot;
  /** cli=Claude CLI；host=Host 内置工具；local=本地 MCP 编排 */
  backend?: "cli" | "host" | "local";
  /** 本轮轨迹中是否出现 mcp__ 工具调用（与 backend=local 无关） */
  mcpUsed?: boolean;
  /** 过程轨迹真相源（与 content 分离） */
  streamEvents?: StreamAgentEvent[];
  /** 可选短摘要，不替代过程 */
  summary?: string;
};

export type AgentTodoItem = {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "completed";
};

type HistMsg = {
  role: string;
  content?: string;
  agentTurn?: AgentTurnMeta;
  requestError?: boolean;
  agentRequestId?: string;
  modelId?: string;
  ts?: number;
};

export function agentProposals(history: HistMsg[]) {
  const proposals = new Map<string, AgentProposal>();
  for (const message of [...history].reverse()) {
    const meta = message.agentTurn;
    const proposal = meta?.proposal;
    if (
      message.role === "assistant" &&
      !message.requestError &&
      meta?.status === "succeeded" &&
      proposal &&
      !proposals.has(proposal.id)
    ) {
      proposals.set(proposal.id, proposal);
    }
  }
  return [...proposals.values()];
}

export function findPlanExecution(history: HistMsg[], planId: string) {
  return [...history]
    .reverse()
    .find(
      (message) =>
        message.role === "assistant" &&
        message.agentTurn?.planId === planId &&
        message.agentTurn.requestId,
    )?.agentTurn;
}

export function pendingHostRuns(history: HistMsg[]) {
  const seen = new Set<string>();
  return history
    .flatMap((message, index) => {
      const request = history[index - 1];
      const meta = message.agentTurn;
      const id = meta?.requestId;
      if (message.role !== "assistant" || meta?.backend !== "host" || !id) return [];
      return [
        {
          id,
          meta,
          model: message.modelId,
          timestamp: message.ts,
          userPrompt: request?.role === "user" ? request.content : undefined,
        },
      ];
    })
    .reverse()
    .filter(({ id, meta }) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return meta.originalIntent !== "chat" && hasPendingAgentWork(meta);
    });
}

/** 最近一条非错误助手消息上的 agentTurn */
export function lastAgentTurnMeta(history: HistMsg[]): AgentTurnMeta | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m?.role !== "assistant" || m.requestError) continue;
    if (
      m.agentTurn &&
      (m.agentTurn.writtenPaths?.length ||
        m.agentTurn.alreadyAppliedPaths?.length ||
        m.agentTurn.filePatches?.length ||
        m.agentTurn.todos?.length ||
        m.agentTurn.verified != null ||
        m.agentTurn.streamEvents?.length)
    ) {
      return m.agentTurn;
    }
    // 兼容：路径行 / Edit 轨迹 / 静音脚注
    const content = String(m.content || "");
    const pathLine = content.match(/^路径[：:]\s*(.+)$/m)?.[1]?.trim();
    const editPaths = [...content.matchAll(/^⋯\s+(?:Edit|Write)\s*[·•]\s*(.+)$/gim)]
      .map((x) =>
        String(x[1] || "")
          .trim()
          .replace(/[…]+$/, ""),
      )
      .filter(Boolean);
    const verified = /测试[：:].*已跑|· verified|\d+\s+passed/i.test(content);
    const backend = /Claude CLI/i.test(content)
      ? ("cli" as const)
      : /本地\s*MCP|local-mcp|本地MCP/i.test(content)
        ? ("local" as const)
        : /Host Agent/i.test(content)
          ? ("host" as const)
          : undefined;
    const mcpUsed = /mcp__/i.test(content);
    const fromPathLine =
      pathLine && pathLine !== "—"
        ? pathLine
            .replace(/…$/, "")
            .split(/[,，]\s*/)
            .map((p) => p.trim())
            .filter((p) => p && p !== "—")
        : [];
    const writtenPaths = [...new Set([...fromPathLine, ...editPaths])].slice(0, 40);
    if (writtenPaths.length)
      return { writtenPaths, verified, backend, ...(mcpUsed ? { mcpUsed } : {}) };
  }
  return null;
}

/**
 * 续作专用：失败回合也是真实任务状态，不能因为 requestError 就跳到更早的成功回合。
 */
export function latestAgentWork(history: HistMsg[]) {
  for (let index = history.length - 1; index > 0; index--) {
    const assistant = history[index];
    const request = history[index - 1];
    const meta = assistant.agentTurn;
    if (assistant.role !== "assistant" || !meta || request.role !== "user") continue;
    const requestId = meta.requestId || request.agentRequestId;
    if (!requestId && !meta.todos?.length && !meta.writtenPaths?.length) continue;
    if (meta.originalIntent === "chat" || meta.proposal) continue;
    if (meta.originalIntent === "readonly" && meta.status === "succeeded" && !meta.todos?.length)
      continue;
    return {
      index,
      meta,
      userPrompt: request.content,
      requestId,
      completed:
        meta.status === "succeeded" ||
        (!assistant.requestError &&
          meta.status == null &&
          (meta.verified === true ||
            Boolean(
              meta.todos?.length && meta.todos.every((item) => item.status === "completed"),
            ))),
    };
  }
  return null;
}

export function lastPendingAgentTurnMeta(history: HistMsg[]): AgentTurnMeta | null {
  const meta = latestAgentWork(history)?.meta || null;
  return hasPendingAgentWork(meta) ? meta : null;
}

/** 失败和未验证的变更仍保留续作资格，成功终态覆盖更早的失败。 */
export function hasPendingAgentWork(meta: AgentTurnMeta | null): boolean {
  if (!meta || meta.status === "succeeded") return false;
  if (meta.status === "incomplete" || (meta.retryable && meta.requestId)) return true;
  if (meta.todos?.some((item) => item.status !== "completed")) return true;
  return meta.verified === false && Boolean(meta.writtenPaths?.length);
}

/** 注入到本轮 userLine 的短上下文（无冗余） */
export function formatAgentTurnMetaAppendix(meta: AgentTurnMeta | null): string {
  if (
    !meta?.writtenPaths?.length &&
    !meta?.alreadyAppliedPaths?.length &&
    !meta?.verified &&
    !meta?.todos?.length
  )
    return "";
  const paths = (meta.writtenPaths || []).slice(0, 12).join(", ");
  const alreadyApplied = (meta.alreadyAppliedPaths || []).slice(0, 12).join(", ");
  const lines = ["【上轮 Agent】"];
  if (paths) lines.push(`已写入：${paths}`);
  if (alreadyApplied) lines.push(`已确认处于目标状态：${alreadyApplied}`);
  if (meta.verified != null) lines.push(`测试：${meta.verified ? "已验证" : "未验证"}`);
  if (meta.backend) lines.push(`后端：${meta.backend}`);
  if (meta.todos?.length) {
    const statusLabel = {
      pending: "待处理",
      in_progress: "进行中",
      completed: "已完成",
    } as const;
    lines.push("任务状态：");
    for (const item of meta.todos.slice(0, 12)) {
      lines.push(`- [${statusLabel[item.status]}] ${item.title}`);
    }
  }
  return lines.join("\n");
}
