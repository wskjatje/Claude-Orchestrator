import { useEffect, useRef, type RefObject } from "react";
import { onBridgeEvent } from "@/lib/install-desktop-bridge";
import { createDeltaCoalescer } from "@/lib/delta-coalescer";

type MessageDeltaDetail = {
  requestId?: string;
  content?: string;
};

/**
 * 订阅 Bridge 流式 delta；后端 emit message_delta 时实时更新当前会话气泡。
 */
export function useChatStream(opts: {
  activeSessionId: string;
  requestId: string | null;
  requestIdRef?: RefObject<string | null>;
  /** 跨页续流：匹配任意进行中 requestId（不必等于当前 activeStreamRequestId） */
  matchRequestId?: (requestId: string) => boolean;
  enabled: boolean;
  onDelta: (sessionId: string, content: string, requestId: string) => void;
}) {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useEffect(() => {
    if (!opts.enabled) return;

    // 一帧内到达的多个分片合并成一次 onDelta，避免每个 token 都触发整页重渲染。
    const coalescer = createDeltaCoalescer((requestId, text) => {
      const { activeSessionId, onDelta } = optsRef.current;
      onDelta(activeSessionId, text, requestId);
    });

    const off = onBridgeEvent("message_delta", (detail) => {
      const { requestId, requestIdRef, matchRequestId } = optsRef.current;
      const payload = (detail || {}) as MessageDeltaDetail;
      const incoming = payload.requestId ?? "";
      if (!incoming) return;
      const liveRequestId = requestIdRef?.current ?? requestId;
      const matched = matchRequestId
        ? matchRequestId(incoming)
        : Boolean(liveRequestId) && incoming === liveRequestId;
      if (!matched) return;
      coalescer.push(incoming, payload.content ?? "");
    });

    return () => {
      // 流式收尾/卸载：丢弃未排空的缓冲，不补发。最终正文由持久化结果统一覆盖，
      // 补发会把后台节流期间积压的整段文本追加到已落定的气泡后面（内容重复）。
      coalescer.discardAll();
      off();
    };
  }, [opts.enabled]);
}
