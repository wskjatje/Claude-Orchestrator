/** 流式分片落到最后一条 assistant 气泡的纯函数（供聊天页与回归脚本共用）。 */

export type StreamAppendMessage = {
  role: "user" | "assistant";
  content: string;
  requestError?: boolean;
};

export const WAITING_PLACEHOLDER = "__WAITING__";
export const STOPPED_PLACEHOLDER = "（生成已停止）";

/**
 * 返回新的消息数组；无可拼接的气泡（非 assistant / 已停止 / 已出错）时原样返回同一个引用。
 */
export function appendAssistantStreamChunk<T extends StreamAppendMessage>(
  prev: T[],
  chunk: string,
): T[] {
  const last = prev[prev.length - 1];
  if (!last || last.role !== "assistant") return prev;
  // 已停止 / 错误气泡不再拼接 delta（避免 Thinking 已清后仍被流式刷回）
  if (last.requestError || last.content === STOPPED_PLACEHOLDER) return prev;
  const nextContent =
    last.content === WAITING_PLACEHOLDER ? chunk : `${last.content}${chunk}`;
  return [...prev.slice(0, -1), { ...last, content: nextContent }];
}
