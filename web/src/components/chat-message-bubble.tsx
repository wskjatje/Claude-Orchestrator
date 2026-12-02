import { memo, useEffect, useRef, useState } from "react";
import { Play } from "lucide-react";
import { cn } from "@/lib/utils";
import { getSecondTick, subscribeSecondTick } from "@/lib/second-ticker";
import { ChatAssistantContent } from "@/components/chat-assistant-content";
import { toolActivityLabel } from "@/lib/chat-tool-activity";
import { ChatMessageContextMenu } from "@/components/chat-message-context-menu";
import { ChatUserMessageBody } from "@/components/chat-user-message-body";
import { CopyTextButton } from "@/components/copy-text-button";
import type { UserImageAttachment } from "@/lib/ollama-messages";
import type { TerminalSelectionPayload } from "@/lib/terminal-selection-meta";
import type { AgentTurnMeta } from "@/lib/agent-turn-meta";
import {
  sanitizeReadonlyAssistantContent,
  shouldForceReadonlyAssistantDisplay,
  stripAgentTurnForReadonlyDisplay,
} from "@/lib/readonly-turn-display";
import { softenStoredAssistantFailure, softenStoredRequestError } from "@/lib/turn-write-close";
import {
  splitAgentFailureForDisplay,
  stripSyntheticFailureSummary,
} from "@/lib/agent-failure-hint";
import { requestTaskResume } from "@/lib/plan-build-request";

export type ChatBubbleMessage = {
  role: "user" | "assistant";
  name?: string;
  time?: string;
  startedAtMs?: number;
  latencyMs?: number;
  content: string;
  attachments?: UserImageAttachment[];
  terminalSnippets?: TerminalSelectionPayload[];
  /** 对应会话 history 中的下标（仅 user 消息） */
  historyIndex?: number;
  /** API / 请求失败 */
  requestError?: boolean;
  /** 硬失败详情横幅；有正文时与 content 并存（对齐 Cursor，不覆盖气泡） */
  requestErrorDetail?: string;
  agentTurn?: AgentTurnMeta;
  suppressFileEdits?: boolean;
  localChannel?: "direct" | "orch";
  /** 工具环实测轨迹；called===0 时展示「未调用工具」 */
  toolsTrace?: { offered: string[]; called: number };
};

function UserMessageBody({
  content,
  attachments,
  terminalSnippets,
  editable,
  onEdit,
  onResend,
}: {
  content: string;
  attachments?: UserImageAttachment[];
  terminalSnippets?: TerminalSelectionPayload[];
  editable?: boolean;
  onEdit?: () => void;
  onResend?: () => void;
}) {
  return (
    <ChatUserMessageBody
      content={content}
      attachments={attachments}
      terminalSnippets={terminalSnippets}
      editable={editable}
      onEdit={onEdit}
      onResend={onResend}
    />
  );
}

function formatWorkedFor(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

/** Cursor 状态行文本的最小保持时间：工具切换再快也不制造闪烁 */
const RUN_LABEL_HOLD_MS = 1500;

/**
 * 对齐 Cursor 的 TextRoll(minHoldMs)：新文案至少等待一个保持窗口再替换，
 * 窗口内到达的更新只记下最新一条，到点统一提交，避免逐秒/逐工具抖动。
 */
function useStableRunLabel(label: string, holdMs = RUN_LABEL_HOLD_MS): string {
  const latest = useRef(label);
  latest.current = label;
  const [shown, setShown] = useState(label);
  const shownSince = useRef(Date.now());
  useEffect(() => {
    if (label === shown) return;
    const delay = Math.max(0, shownSince.current + holdMs - Date.now());
    const handle = setTimeout(() => {
      shownSince.current = Date.now();
      setShown(latest.current);
    }, delay);
    return () => clearTimeout(handle);
  }, [label, shown, holdMs]);
  return shown;
}

function AgentWorkedFor({
  startedAtMs,
  latencyMs,
  running,
  failed,
  agentTurn,
  showOutcome = true,
}: {
  startedAtMs?: number;
  latencyMs?: number;
  running: boolean;
  failed: boolean;
  agentTurn?: AgentTurnMeta;
  /** 错误块已说明失败原因时不再重复「执行未完成」标签（对齐 Cursor 状态行） */
  showOutcome?: boolean;
}) {
  const [now, setNow] = useState(getSecondTick);
  useEffect(() => {
    if (!running || !startedAtMs) return;
    setNow(Date.now());
    // 共用全局秒表：多个并发会话只维护一个定时器
    return subscribeSecondTick(setNow);
  }, [running, startedAtMs]);
  const events = agentTurn?.streamEvents || [];
  const activeTool = running
    ? [...events].reverse().find((event) => event.type === "tool" && event.status === "running")
    : undefined;
  // Cursor 运行态只显示当前动作（最新工具行）或 Working，不展示逐秒耗时
  const actionText = running
    ? activeTool
      ? [
          toolActivityLabel(activeTool.tool || activeTool.name || "工具"),
          activeTool.path || activeTool.arg,
        ]
          .filter(Boolean)
          .join(" · ")
      : "Working"
    : "";
  const stableAction = useStableRunLabel(actionText);
  const elapsed = latencyMs ?? (startedAtMs ? Math.max(0, now - startedAtMs) : 0);
  if (!elapsed && !running) return null;
  const failedTools = events.filter(
    (event) => event.type === "tool" && event.status === "fail",
  ).length;
  if (running) {
    return (
      <div className="chat-agent-run-status" data-run-state="running">
        <span className="chat-agent-run-spinner" aria-hidden="true" />
        <span className="chat-agent-run-current">{stableAction}</span>
      </div>
    );
  }
  return (
    <div className="chat-agent-run-status" data-run-state={failed ? "failed" : "completed"}>
      <span className="chat-agent-worked-for">Worked for {formatWorkedFor(elapsed)}</span>
      {failed && showOutcome ? (
        <span className="chat-agent-run-outcome chat-agent-run-outcome--failed">执行未完成</span>
      ) : null}
      {agentTurn?.writtenPaths?.length ? (
        <span className="chat-agent-run-outcome">
          {agentTurn.writtenPaths.length} files changed
        </span>
      ) : null}
      {failedTools ? (
        <span className="chat-agent-run-outcome">{failedTools} failed tools</span>
      ) : null}
    </div>
  );
}

function WaitingReply({ modelName }: { modelName: string }) {
  return (
    <div
      className="chat-waiting flex items-center gap-2 py-0.5 text-muted-foreground"
      aria-live="polite"
      aria-label={`${modelName} 正在思考`}
    >
      <span className="thinking-dots" aria-hidden>
        <span className="thinking-dot" />
        <span className="thinking-dot" />
        <span className="thinking-dot" />
      </span>
      <span className="chat-waiting-label text-[12px] tracking-tight">Thinking</span>
    </div>
  );
}

function MessageBubbleInner({
  m,
  priorUserLine,
  priorUserHistoryIndex,
  hasDesktopApi,
  onWriteToWorkspace,
  onGenerateChain,
  onEditUserMessage,
  onRequestResendUserMessage,
  onAssistantContentPatch,
}: {
  m: ChatBubbleMessage;
  /** 本条助手回复前一条用户原文；用于渲染硬闸（不问改就不刷 Edit / 本地MCP） */
  priorUserLine?: string;
  /** 前一条用户 historyIndex；失败助手「重试」用 */
  priorUserHistoryIndex?: number;
  hasDesktopApi?: boolean;
  onWriteToWorkspace?: (content: string) => void;
  onGenerateChain?: (content: string) => void;
  onEditUserMessage?: (historyIndex: number) => void;
  onRequestResendUserMessage?: (
    historyIndex: number,
    retryMode?: "same" | "auto" | "diagnose",
  ) => void;
  onAssistantContentPatch?: (historyIndex: number, nextContent: string) => void | Promise<void>;
}) {
  const rowRef = useRef<HTMLDivElement>(null);

  if (m.role === "user") {
    return (
      <ChatMessageContextMenu
        role="user"
        rowRef={rowRef}
        content={m.content}
        historyIndex={m.historyIndex}
        hasDesktopApi={hasDesktopApi}
        onEdit={
          m.historyIndex != null && onEditUserMessage
            ? () => onEditUserMessage(m.historyIndex!)
            : undefined
        }
        onResend={
          m.historyIndex != null && onRequestResendUserMessage
            ? () => onRequestResendUserMessage(m.historyIndex!)
            : undefined
        }
      >
        <div ref={rowRef} className="chat-message-row chat-message-row--user">
          <div className="group/bubble chat-message-col">
            <div className="chat-bubble-user">
              <UserMessageBody
                content={m.content}
                attachments={m.attachments}
                terminalSnippets={m.terminalSnippets}
                editable={
                  m.historyIndex != null &&
                  typeof onEditUserMessage === "function" &&
                  m.content !== "__WAITING__"
                }
                onEdit={
                  m.historyIndex != null && onEditUserMessage
                    ? () => onEditUserMessage(m.historyIndex!)
                    : undefined
                }
                onResend={
                  m.historyIndex != null && onRequestResendUserMessage
                    ? () => onRequestResendUserMessage(m.historyIndex!)
                    : undefined
                }
              />
            </div>
          </div>
        </div>
      </ChatMessageContextMenu>
    );
  }

  const softenedError = softenStoredRequestError(m.requestErrorDetail);
  const failDisplay = softenedError.text ? splitAgentFailureForDisplay(softenedError.text) : null;
  const forceReadonly = shouldForceReadonlyAssistantDisplay({
    userLine: priorUserLine || "",
    suppressFileEdits: m.suppressFileEdits,
    requestError: softenedError.suppressErrorChrome ? false : m.requestError,
  });
  const displayContent =
    m.content === "__WAITING__"
      ? m.content
      : softenStoredAssistantFailure(
          forceReadonly ? sanitizeReadonlyAssistantContent(m.content) : m.content,
        );
  /** 失败横幅已说明进度时，正文不再重复合成的「执行未完成」段 */
  const shownContent = failDisplay ? stripSyntheticFailureSummary(displayContent) : displayContent;
  const displayAgentTurn = forceReadonly
    ? stripAgentTurnForReadonlyDisplay(m.agentTurn)
    : m.agentTurn;
  const suppressEdits = Boolean(forceReadonly || m.requestError || m.suppressFileEdits);
  /** 对齐 Cursor：可续跑的错误回合把「继续此任务」作为操作 chip 贴在错误标题行，而不是另起按钮 */
  const canResumeInline = Boolean(
    failDisplay &&
    displayAgentTurn?.backend === "host" &&
    displayAgentTurn.status === "incomplete" &&
    displayAgentTurn.requestId,
  );

  return (
    <ChatMessageContextMenu
      role="assistant"
      rowRef={rowRef}
      content={shownContent}
      hasDesktopApi={hasDesktopApi}
      onWriteToWorkspace={onWriteToWorkspace}
      onGenerateChain={onGenerateChain}
      onRetry={
        m.requestError && priorUserHistoryIndex != null && onRequestResendUserMessage
          ? () => onRequestResendUserMessage(priorUserHistoryIndex)
          : undefined
      }
      onRetryAuto={
        m.requestError && priorUserHistoryIndex != null && onRequestResendUserMessage
          ? () => onRequestResendUserMessage(priorUserHistoryIndex, "auto")
          : undefined
      }
      onRetryDiagnose={
        m.requestError && priorUserHistoryIndex != null && onRequestResendUserMessage
          ? () => onRequestResendUserMessage(priorUserHistoryIndex, "diagnose")
          : undefined
      }
    >
      <div
        ref={rowRef}
        className="chat-message-row chat-message-row--assistant"
        data-history-index={m.historyIndex != null ? String(m.historyIndex) : undefined}
      >
        <div className="group/bubble chat-message-col chat-message-col--wide">
          {/* Cursor 不在每条回复上挂模型名/时间/通道徽章；只保留悬停复制 */}
          <div className="chat-message-meta chat-message-meta--copy">
            {shownContent !== "__WAITING__" ? (
              <CopyTextButton
                text={shownContent}
                label="复制"
                copiedLabel="已复制"
                size="xs"
                iconOnly
                className="copy-text-btn"
              />
            ) : null}
          </div>
          <div
            className={cn(
              "chat-bubble-assistant",
              /* 仅「整段即错误文案」时整泡标红；有 detail+正文则横幅提示，正文正常展示 */
              m.requestError &&
                !softenedError.suppressErrorChrome &&
                !softenedError.text &&
                "chat-bubble-assistant--error",
            )}
          >
            <AgentWorkedFor
              startedAtMs={m.startedAtMs}
              latencyMs={m.latencyMs}
              running={Boolean(m.startedAtMs && m.latencyMs == null)}
              failed={m.requestError === true}
              agentTurn={displayAgentTurn}
              showOutcome={!failDisplay}
            />
            {shownContent === "__WAITING__" && !displayAgentTurn?.streamEvents?.length ? (
              m.startedAtMs ? null : (
                <WaitingReply modelName={m.name ?? "assistant"} />
              )
            ) : (
              <ChatAssistantContent
                content={shownContent === "__WAITING__" ? "" : shownContent}
                agentTurn={displayAgentTurn}
                running={Boolean(m.startedAtMs && m.latencyMs == null)}
                resumeActionInline={canResumeInline}
                suppressFileEdits={suppressEdits}
                onContentPatch={
                  m.historyIndex != null &&
                  onAssistantContentPatch &&
                  !m.requestError &&
                  !suppressEdits
                    ? (next) => onAssistantContentPatch(m.historyIndex!, next)
                    : undefined
                }
              />
            )}
            {/* 错误块放在回合内容之后（对齐 Cursor），并内联续跑操作 */}
            {failDisplay ? (
              <div className="chat-assistant-fail-banner" role="alert">
                <div className="chat-assistant-fail-head">
                  {failDisplay.title ? (
                    <span className="chat-assistant-fail-title">{failDisplay.title}</span>
                  ) : null}
                  {canResumeInline ? (
                    <button
                      type="button"
                      className="chat-resume-chip"
                      onClick={() =>
                        requestTaskResume(
                          displayAgentTurn!.requestId!,
                          displayAgentTurn!.execution?.interactionMode,
                        )
                      }
                    >
                      <Play className="chat-resume-chip-icon" aria-hidden />
                      继续此任务
                    </button>
                  ) : null}
                </div>
                {failDisplay.detail ? (
                  <div className="chat-assistant-fail-text">{failDisplay.detail}</div>
                ) : null}
                {failDisplay.hint ? (
                  <div className="chat-assistant-fail-hint">{failDisplay.hint}</div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </ChatMessageContextMenu>
  );
}

function attachmentsEqual(
  a?: ChatBubbleMessage["attachments"],
  b?: ChatBubbleMessage["attachments"],
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((item, i) => item.dataUrl === b[i]?.dataUrl && item.name === b[i]?.name);
}

function terminalSnippetsEqual(
  a?: TerminalSelectionPayload[],
  b?: TerminalSelectionPayload[],
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every(
    (item, i) =>
      item.text === b[i]?.text &&
      item.sourceLabel === b[i]?.sourceLabel &&
      item.startLine === b[i]?.startLine &&
      item.endLine === b[i]?.endLine,
  );
}

function agentTurnEqual(a?: AgentTurnMeta, b?: AgentTurnMeta): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.backend === b.backend &&
    a.structuredResult === b.structuredResult &&
    a.status === b.status &&
    a.mcpUsed === b.mcpUsed &&
    a.verified === b.verified &&
    a.summary === b.summary &&
    JSON.stringify(a.todos || []) === JSON.stringify(b.todos || []) &&
    (a.writtenPaths || []).join("\0") === (b.writtenPaths || []).join("\0") &&
    (a.filePatches || [])
      .map((p) => `${p.path}:${(p.before || "").length}:${(p.after || "").length}`)
      .join("\0") ===
      (b.filePatches || [])
        .map((p) => `${p.path}:${(p.before || "").length}:${(p.after || "").length}`)
        .join("\0") &&
    (a.streamEvents?.length || 0) === (b.streamEvents?.length || 0) &&
    JSON.stringify(a.streamEvents || []) === JSON.stringify(b.streamEvents || []) &&
    JSON.stringify(a.turnFooter || null) === JSON.stringify(b.turnFooter || null)
  );
}

export const MessageBubble = memo(MessageBubbleInner, (prev, next) => {
  return (
    prev.m.role === next.m.role &&
    prev.m.content === next.m.content &&
    prev.m.name === next.m.name &&
    prev.m.time === next.m.time &&
    prev.priorUserLine === next.priorUserLine &&
    prev.priorUserHistoryIndex === next.priorUserHistoryIndex &&
    prev.hasDesktopApi === next.hasDesktopApi &&
    prev.onWriteToWorkspace === next.onWriteToWorkspace &&
    prev.onGenerateChain === next.onGenerateChain &&
    prev.onEditUserMessage === next.onEditUserMessage &&
    prev.onRequestResendUserMessage === next.onRequestResendUserMessage &&
    prev.onAssistantContentPatch === next.onAssistantContentPatch &&
    prev.m.historyIndex === next.m.historyIndex &&
    prev.m.requestError === next.m.requestError &&
    prev.m.requestErrorDetail === next.m.requestErrorDetail &&
    prev.m.startedAtMs === next.m.startedAtMs &&
    prev.m.latencyMs === next.m.latencyMs &&
    prev.m.suppressFileEdits === next.m.suppressFileEdits &&
    prev.m.localChannel === next.m.localChannel &&
    prev.m.toolsTrace?.called === next.m.toolsTrace?.called &&
    (prev.m.toolsTrace?.offered?.join("\0") ?? "") ===
      (next.m.toolsTrace?.offered?.join("\0") ?? "") &&
    agentTurnEqual(prev.m.agentTurn, next.m.agentTurn) &&
    attachmentsEqual(prev.m.attachments, next.m.attachments) &&
    terminalSnippetsEqual(prev.m.terminalSnippets, next.m.terminalSnippets)
  );
});
