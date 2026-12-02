import type { AgentTurnMeta } from "@/lib/agent-turn-meta";
import type { DiskMsg } from "@/lib/chat-send-helpers";
import { formatAssistantFailure } from "@/lib/chat-send-helpers";
import {
  buildShortAgentSummary,
  shapeAgentTurnDisplay,
  toolTraceToStreamEvents,
} from "@/lib/compress-agent-display";

export type DurableHostRunResult = {
  ok: boolean;
  content?: string;
  error?: string | null;
  aborted?: boolean;
  writtenPaths?: string[];
  alreadyAppliedPaths?: string[];
  errorType?: string;
  retryable?: boolean;
  verified?: boolean;
  truncated?: boolean;
  checkpointId?: string | null;
  proposal?: AgentTurnMeta["proposal"];
  execution?: AgentTurnMeta["execution"];
  filePatches?: AgentTurnMeta["filePatches"];
  todos?: AgentTurnMeta["todos"];
  toolTrace?: Array<{
    tool: string;
    detail?: string;
    path?: string;
    args?: Record<string, unknown>;
    ok?: boolean;
    output?: string;
    exitCode?: number;
  }>;
  backend?: string;
  model?: string;
  /** Bridge 已无该运行的持久化记录（如重启后丢失）：不可续跑 */
  runMissing?: boolean;
};

export type PendingDurableHostRun = {
  sessionId: string;
  requestId: string;
  userIndex: number;
  modelId: string;
};

/**
 * 找出已写入会话、但尚无对应助手终态的 Host 运行。
 * 仅信任显式 requestId；不根据文案、时间或模型名猜测。
 */
export function findPendingDurableHostRuns(
  sessions: Array<{ id: string; modelId: string; history: DiskMsg[] }>,
): PendingDurableHostRun[] {
  const pending: PendingDurableHostRun[] = [];
  for (const session of sessions) {
    for (let index = 0; index < session.history.length; index += 1) {
      const message = session.history[index];
      if (message?.role !== "user" || !message.agentRequestId) continue;
      if (session.history[index + 1]?.role === "assistant") continue;
      pending.push({
        sessionId: session.id,
        requestId: message.agentRequestId,
        userIndex: index,
        modelId: session.modelId,
      });
    }
  }
  return pending;
}

function normalizePaths(paths: unknown): string[] {
  if (!Array.isArray(paths)) return [];
  return [
    ...new Set(
      paths
        .map(String)
        .map((path) => path.trim())
        .filter(Boolean),
    ),
  ];
}

/** 将持久化 Host 终态还原为普通会话消息；只展示结果中真实存在的字段。 */
export function buildRecoveredHostAssistant(
  result: DurableHostRunResult,
  fallbackModelId: string,
  requestId = "",
): DiskMsg {
  const writtenPaths = normalizePaths(result.writtenPaths);
  const alreadyAppliedPaths = normalizePaths(result.alreadyAppliedPaths);
  const todos = Array.isArray(result.todos) ? result.todos : [];
  const toolTrace = Array.isArray(result.toolTrace) ? result.toolTrace : [];
  const streamEvents = toolTraceToStreamEvents(toolTrace);
  const verified = result.verified === true;
  const modelId = String(result.model || fallbackModelId || "").trim() || fallbackModelId;
  // 运行记录已丢失时不得挂 requestId：界面的「继续此任务」会调用一个不存在的运行。
  const resumableRequestId = result.runMissing ? "" : requestId;
  const billingSource =
    result.backend === "ollama"
      ? ("local" as const)
      : ["cloud", "anthropic", "gemini"].includes(String(result.backend || ""))
        ? ("cloud" as const)
        : undefined;
  const summary = buildShortAgentSummary(writtenPaths, verified, String(result.content || ""));
  const agentTurn: AgentTurnMeta = {
    writtenPaths,
    status: result.ok && !result.truncated ? "succeeded" : "incomplete",
    ...(resumableRequestId ? { requestId: resumableRequestId } : {}),
    ...(result.checkpointId ? { checkpointId: result.checkpointId } : {}),
    ...(result.execution ? { execution: result.execution, planId: result.execution.planId } : {}),
    ...(result.execution?.originalIntent
      ? { originalIntent: result.execution.originalIntent }
      : {}),
    ...(result.execution?.taskPrompt ? { taskPrompt: result.execution.taskPrompt } : {}),
    requiresWrite: result.execution?.requiresWrite,
    ...(result.proposal && result.ok && !result.truncated ? { proposal: result.proposal } : {}),
    ...(result.filePatches?.length ? { filePatches: result.filePatches } : {}),
    ...(alreadyAppliedPaths.length ? { alreadyAppliedPaths } : {}),
    verified,
    ...(todos.length ? { todos } : {}),
    backend: "host",
    ...(streamEvents.length ? { streamEvents } : {}),
    ...(summary ? { summary } : {}),
    ...(result.retryable === true &&
    (result.errorType === "model-timeout" ||
      result.errorType === "no-progress" ||
      result.errorType === "verification-unavailable") &&
    resumableRequestId
      ? { requestId: resumableRequestId, errorType: result.errorType, retryable: true }
      : {}),
  };

  if (!result.ok) {
    const completed = todos.filter((item) => item.status === "completed").length;
    const summary = [
      "执行未完成。",
      todos.length ? `任务进度 ${completed}/${todos.length}。` : "",
      writtenPaths.length
        ? `已记录 ${writtenPaths.length} 个关联文件。`
        : alreadyAppliedPaths.length
          ? `已确认 ${alreadyAppliedPaths.length} 个文件处于目标状态。`
          : "本轮未写入任何文件。",
    ]
      .filter(Boolean)
      .join(" ");
    const content = [String(result.content || "").trim(), summary].filter(Boolean).join("\n\n");
    const error = String(result.error || "Host Agent 已结束，但未返回失败原因。");
    return {
      role: "assistant",
      content,
      ts: Date.now(),
      requestError: !result.aborted,
      requestErrorDetail: result.aborted
        ? undefined
        : formatAssistantFailure({ error, errorType: result.errorType }),
      ...(billingSource ? { billingSource } : {}),
      modelId,
      ...(result.execution?.readOnly ? { suppressFileEdits: true } : {}),
      agentTurn,
    };
  }

  const shaped = shapeAgentTurnDisplay({
    content: String(result.content || "").trim() || summary || "任务已执行完成。",
    streamEvents,
    writtenPaths,
    verified,
    summary,
  });
  return {
    role: "assistant",
    content: shaped.content,
    ts: Date.now(),
    ...(result.truncated
      ? {
          requestError: true,
          requestErrorDetail: "已达到工具轮次上限，以下为已保存的部分结果与执行过程。",
        }
      : {}),
    ...(billingSource ? { billingSource } : {}),
    modelId,
    ...(result.execution?.readOnly ? { suppressFileEdits: true } : {}),
    agentTurn: {
      ...agentTurn,
      ...(shaped.streamEvents.length ? { streamEvents: shaped.streamEvents } : {}),
    },
  };
}
