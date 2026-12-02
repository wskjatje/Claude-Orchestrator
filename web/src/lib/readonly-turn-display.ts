/**
 * 展示层硬闸：只读问答即使历史缺 suppressFileEdits / 旧前端漏写，也不渲染 Edit 卡与「本地MCP」。
 */
import { isReadOnlyUserIntent } from "@/lib/turn-policy";
import { stripAllWorkspaceWritePayloads } from "@/lib/assistant-reply";
import { parseChatFileEdits } from "@/lib/parse-chat-file-edits";
import { getWorkbenchInteractionMode } from "@/lib/workbench-interaction-mode";
import type { AgentTurnMeta } from "@/lib/agent-turn-meta";
import { sanitizeDirectChatReply } from "../../../shared/sanitize-direct-reply.mjs";

export function previousUserLineForAssistant(
  history: { role: string; content: string }[],
  assistantIndex: number,
): string {
  for (let i = assistantIndex - 1; i >= 0; i--) {
    const m = history[i];
    if (m?.role === "user") return String(m.content || "");
  }
  return "";
}

/** 本条助手回复是否应按只读问答展示（不问改就不写、不刷文件卡） */
export function shouldForceReadonlyAssistantDisplay(opts: {
  userLine: string;
  suppressFileEdits?: boolean;
  requestError?: boolean;
}): boolean {
  // requestError 不强制只读消毒：保留围栏/半截原文供对照横幅；Edit 卡仍由气泡侧 suppressEdits 压制
  if (opts.requestError) return false;
  if (opts.suppressFileEdits) return true;
  if (getWorkbenchInteractionMode() === "ask") return true;
  return isReadOnlyUserIntent(opts.userLine);
}

/** 剥写盘载荷 + 文件卡可解析块；去掉「已完成 N 处改动」类 Agent 收尾；剥伪工具协议（shared 单源） */
export function sanitizeReadonlyAssistantContent(text: string): string {
  let out = sanitizeDirectChatReply(String(text || ""));
  out = stripAllWorkspaceWritePayloads(out);
  const { edits, stripped } = parseChatFileEdits(out);
  if (edits.length) out = stripped.trim() || out;
  out = out
    .replace(/^已完成\s*\d+\s*处改动。?\s*/gm, "")
    .replace(/\n已完成\s*\d+\s*处改动。?/g, "")
    .replace(/\n*【工作区已写入】[\s\S]*$/u, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return out;
}

export function stripAgentTurnForReadonlyDisplay(
  agentTurn: AgentTurnMeta | undefined,
): AgentTurnMeta | undefined {
  if (!agentTurn) return undefined;
  // 只读：丢掉写盘路径，避免 Edit 卡。已发生的 MCP 调用保留（无调用则不留徽章）
  if (
    !agentTurn.proposal &&
    !agentTurn.execution &&
    !agentTurn.mcpUsed &&
    !(agentTurn.streamEvents && agentTurn.streamEvents.length)
  ) {
    return undefined;
  }
  return {
    backend: agentTurn.backend,
    structuredResult: agentTurn.structuredResult,
    requestId: agentTurn.requestId,
    status: agentTurn.status,
    ...(agentTurn.proposal ? { proposal: agentTurn.proposal } : {}),
    ...(agentTurn.execution ? { execution: agentTurn.execution } : {}),
    ...(agentTurn.mcpUsed ? { mcpUsed: true } : {}),
    ...(agentTurn.streamEvents?.length ? { streamEvents: agentTurn.streamEvents } : {}),
    ...(agentTurn.summary ? { summary: agentTurn.summary } : {}),
    ...(agentTurn.todos?.length ? { todos: agentTurn.todos } : {}),
  };
}
