import { useCallback, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";
import { getDesktop } from "@/lib/desktop-api";
import {
  collectAtSkillStems,
  loadComposerSkillSnippet,
  prependSkillSnippet,
} from "@/lib/composer-skill-inject";
import { dedupeSkillStems } from "@/lib/agent-skill-defaults";
import { expandAtMentionsInUserLine } from "@/lib/composer-at-mention";
import { getEditorSelectionSnapshot } from "@/lib/editor-selection-snapshot";
import { autoAcceptPendingFromAssistantReply } from "@/lib/agent-auto-accept-pending";
import { toastMcpHealthIfDegraded } from "@/lib/mcp-health-hint";
import {
  formatAgentTurnMetaAppendix,
  hasPendingAgentWork,
  lastAgentTurnMeta,
  agentProposals,
  findPlanExecution,
  pendingHostRuns,
  latestAgentWork,
  type AgentTurnMeta,
} from "@/lib/agent-turn-meta";
import {
  resetLiveComposerTurnSignals,
  snapshotComposerTurnFooter,
} from "@/lib/workbench-composer-turn-footer";
import { getWorkbenchInteractionMode } from "@/lib/workbench-interaction-mode";
import { toastWorkspaceWriteSuccess } from "@/lib/toast-workspace-write";
import {
  mergeAgentFilePatches,
  normalizeWritePatches,
  type AgentFilePatch,
} from "@/lib/agent-file-patch";
import { stashWorkspaceWriteCheckpoint } from "@/lib/workspace-write-checkpoint";
import {
  buildShortAgentSummary,
  extractStreamEventsFromContent,
  extractWrittenPathsFromAgentContent,
  isPlausibleWorkspaceRelPath,
  mergeStreamEvents,
  looksLikeAgentTurnReport,
  shapeAgentTurnDisplay,
  eventsHaveMcpTool,
  toolTraceToStreamEvents,
} from "@/lib/compress-agent-display";
import {
  collectPriorUserAttachments,
  mergeInlineAttachments,
  modelSupportsChatVision,
  visionRequiredError,
} from "@/lib/chat-image-attach";
import { type PriorTurn, type UserImageAttachment } from "@/lib/ollama-messages";
import {
  ingestWorkspaceWritesDetailed,
  parseWorkspaceWriteItemsFromBubble,
  stripLargeAssistantArtifacts,
  stripAllWorkspaceWritePayloads,
} from "@/lib/assistant-reply";
import { buildLineDiffPreview, parseChatFileEdits } from "@/lib/parse-chat-file-edits";
import { sanitizeReadonlyAssistantContent } from "@/lib/readonly-turn-display";
import { autoSaveChainFromReply, notifyAutoSavedChain } from "@/lib/auto-save-chain-from-reply";
import {
  parseWbsChainIntent,
  WBS_GENERATE_PM_PROMPT,
  type WbsChainSyncResult,
} from "@/lib/wbs-chain-registry";
import { handleChainChatCommand } from "@/lib/run-chain-from-chat";
import { syncOfficialGenericChains } from "@/lib/sync-official-chains";
import { buildAgentChainCatalogMarkdown } from "@/lib/agent-chain-catalog";
import { parseChainCommand } from "@/lib/parse-chain-command";
import { resolveAgentForTurn } from "@/lib/resolve-agent-for-turn";
import { parseParallelIntent } from "@/lib/parse-parallel-intent";
import { type ParallelDispatchConfig } from "@/components/parallel-dispatch-dialog";
import { maybeToastMissingWorkspaceWrite } from "@/lib/maybe-toast-workspace-write";
import { restoreUserMsgToComposer } from "@/lib/restore-user-composer";
import { isBulkWriteProjectMessage } from "@/lib/confirm-write";
import { BROWSER_MODE_CHAT_MESSAGE, RPC_REQUEST_CANCELLED } from "@/lib/ui-copy";
import { isRpcUserAbortError, normalizeRpcErrorMessage } from "@/lib/bridge-connection-error";
import {
  isProjectPreviewMessage,
  isStopPreviewMessage,
  performStopPreview,
} from "@/lib/project-preview";
import { isOpenTerminalMessage } from "@/lib/workspace-terminal-client";
import { enabledMcpNamesRequiringCliChannel, mcpCliGateFailureMessage } from "@/lib/mcp-cli-gate";
import {
  expandUserLineWithWorkspaceFiles,
  preReadInstructedWorkspaceFiles,
  buildDocsFileListHint,
  buildSlimProjectBrief,
} from "@/lib/expand-user-line-workspace-files";
import {
  classifyTurnIntent,
  isBareContinuation,
  isExplicitToolInvocation,
  resolveTurnPolicy,
} from "@/lib/turn-policy";
import { shouldUseUnifiedAgentLoop } from "@/lib/agent-execution-route";
import { assertAgentWriteCloseLoop } from "@/lib/turn-write-close";
import { echoAgentRunsInWorkbenchTerminal } from "@/lib/workbench-terminal-run-bridge";
import { formatTurnAuditMessage } from "../../../shared/turn-audit.mjs";
import { buildInterruptedAssistantMessage } from "../../../shared/interrupted-agent-turn.mjs";
import { buildAgentRoutedInstruction } from "@/lib/agent-skill-routing";
import { buildSubagentUserLine } from "@/lib/parse-agent-command";
import { isAutoAgentBasename } from "@/lib/agent-basename";
import { loadAgentContextAppendix } from "@/lib/agent-context-appendix";
import {
  inferModelRouteHint,
  isAutoModelSelection,
  isClaudeCliModel,
  resolveModelForExecution,
  CLOUD_PROVIDER_REQUIRED_ERROR,
  LOCAL_PROVIDER_REQUIRED_ERROR,
  LOCAL_MODEL_NOT_INSTALLED_ERROR,
  MODEL_NOT_IN_POOL_ERROR,
  type ModelCatalogPools,
} from "@/lib/model-catalog";
import {
  getCachedContextLength,
  getCachedModelCapability,
  recommendToolsCapableModel,
  rememberModelCapability,
} from "@/lib/model-capability-cache";
import { resolvePriorBudget, slimPriorMessagesForApi } from "@/lib/slim-prior-messages";
import {
  isSummarizeSlashCommand,
  nextModelHistoryPatch,
  resolveModelPriorBase,
  summarizeSessionHistory,
} from "@/lib/session-summarize";
import {
  CHAT_CLI_CONTEXT_HINT,
  CHAT_SUMMARIZE_CLI_SESSION_RESET,
  CHAT_SUMMARIZE_TOO_SHORT,
} from "@/lib/ui-copy";
import { estimateContextUsage } from "@/lib/context-usage";
import { buildContextParts } from "@/lib/context-parts";
import { loadProjectRulesSnippet } from "@/lib/project-rules";
import { resolveTurnUsage, type TurnUsage } from "@/lib/turn-usage";
import { clearLiveExecChannel, setLiveExecChannel } from "@/lib/live-exec-channel";
import { type PendingFileEntry } from "@/components/composer-file-attachments";
import { type PendingTerminalSnippet } from "@/components/composer-terminal-attachments";
import { type PendingDomElement } from "@/lib/dom-element-meta";
import type { TerminalSelectionPayload } from "@/lib/terminal-selection-meta";
import type { DesktopApi } from "@/types/desktop";
import {
  clearExplicitEmptyChatSessionIf,
  getChatSessionsCache,
  setChatSessionsCache,
} from "@/lib/chat-sessions-store";
import { workspaceSessionKey, stampSessionWorkspaceIfMissing } from "@/lib/chat-session-workspace";
import type { ChatStateValue } from "@/contexts/chat-state-context";
import {
  assistantBubbleName,
  buildComposerUserLine,
  buildPlainChatPrompt,
  createHistoryRewrite,
  diskToDisplay,
  formatAssistantFailure,
  newLocalId,
  priorTurnsToOrchestrationMessages,
  toastIfLocalOrchestrationHints,
  toastIngestWorkspaceHint,
  type ChatHistoryRewrite,
  type ChatSession,
  type DiskMsg,
  type Msg,
  type OrchMode,
} from "@/lib/chat-send-helpers";

export type UseChatSendArgs = {
  navigate: ReturnType<typeof useNavigate>;
  chatCtx: ChatStateValue;
  getCachedSettings: (
    api: DesktopApi,
  ) => Promise<Awaited<ReturnType<DesktopApi["getChatSettings"]>>>;
  resetScrollFollow: () => void;
  patchSession: (
    sessionId: string,
    patch: (session: ChatSession) => ChatSession,
    persistActiveId?: string,
    historyRewrite?: ChatHistoryRewrite,
  ) => Promise<ChatSession[]>;
  persist: (nextSessions: ChatSession[], nextActive: string) => Promise<void>;
  clearExplicitEmptyChatSessionIf: (sessionId: string) => void;
  pruneWorkspaceSessions: (keepId: string) => Promise<ChatSession[]>;
  appendLocalChatExchange: (
    sessionId: string,
    userLine: string,
    assistantLine: string,
  ) => Promise<void>;
  appendAgentExecEvent: (payload: {
    agent: string;
    mode: OrchMode;
    source: "chat_command" | "chain_step";
    phase?: "start" | "end";
    taskId?: string;
    instruction?: string;
    modelId?: string;
  }) => Promise<void>;
  runPmDelegationRuntime: () => Promise<void>;
  runParallelDelegation: (
    config: ParallelDispatchConfig,
    continuation: { id: string; text: string; workspacePath?: string },
  ) => Promise<void>;
  runOrchestrationChain: (
    opts?: import("@/lib/orchestration-chain-runner").ChainRunOptions,
  ) => Promise<void>;
  performBulkWriteProject: (text: string) => Promise<void>;
  runProjectPreview: (text: string) => Promise<void>;
  stemAgentMeta: (stem: string) => Pick<DiskMsg, "agentStem" | "agentLabel">;
  runWorkflowFromWbsRef: RefObject<
    | ((opts?: {
        preferredPath?: string;
        quietPickToast?: boolean;
        wbsOnly?: boolean;
        autoRun?: boolean;
        recordUserLine?: string;
      }) => Promise<WbsChainSyncResult | null>)
    | null
  >;
  input: string;
  pendingImages: (UserImageAttachment & { id: string })[];
  pendingFiles: PendingFileEntry[];
  pendingTerminalSnippets: PendingTerminalSnippet[];
  pendingDomElements: PendingDomElement[];
  selectedSkillStems: string[];
  activeId: string;
  globalModel: string;
  localAgentBasename: string;
  orchMode: OrchMode;
  orchestratorModels: string[];
  localOllamaTags: string[];
  setInput: Dispatch<SetStateAction<string>>;
  setPendingImages: Dispatch<SetStateAction<(UserImageAttachment & { id: string })[]>>;
  setPendingFiles: Dispatch<SetStateAction<PendingFileEntry[]>>;
  setPendingTerminalSnippets: Dispatch<SetStateAction<PendingTerminalSnippet[]>>;
  setPendingDomElements: Dispatch<SetStateAction<PendingDomElement[]>>;
  setSelectedSkillStems: Dispatch<SetStateAction<string[]>>;
  setStopRequested: Dispatch<SetStateAction<boolean>>;
  setSessionSending: (sessionId: string, value: boolean) => void;
  setEditComposer: Dispatch<
    SetStateAction<{
      input: string;
      pendingImages: (UserImageAttachment & { id: string })[];
      pendingFiles: PendingFileEntry[];
      pendingTerminalSnippets: PendingTerminalSnippet[];
      pendingDomElements: PendingDomElement[];
    } | null>
  >;
  setEditHistoryIndex: Dispatch<SetStateAction<number | null>>;
  setSessions: Dispatch<SetStateAction<ChatSession[]>>;
  setMessages: Dispatch<SetStateAction<Msg[]>>;
  /** 当前对话已渲染的消息（乐观回显需以此为基准并同步上下文） */
  messagesRef?: RefObject<Msg[]>;
  setActiveStreamRequestId: Dispatch<SetStateAction<string | null>>;
  setTerminalOpen: Dispatch<SetStateAction<boolean>>;
  setParallelDialogPreset: Dispatch<SetStateAction<string[] | undefined>>;
  setParallelDialogDefaultTask: Dispatch<SetStateAction<string | undefined>>;
  setParallelDialogOpen: Dispatch<SetStateAction<boolean>>;
  sendPayloadOverrideRef: RefObject<{
    text: string;
    pendingImages: (UserImageAttachment & { id: string })[];
    pendingFiles: PendingFileEntry[];
    pendingTerminalSnippets: PendingTerminalSnippet[];
    pendingDomElements?: PendingDomElement[];
    /** 省略则保留完整历史 */
    editCutoff?: number;
    rewriteHistory?: true;
    planId?: string;
    resumeRequestId?: string;
  } | null>;
  editComposerRef: RefObject<{
    input: string;
    pendingImages: (UserImageAttachment & { id: string })[];
    pendingFiles: PendingFileEntry[];
    pendingTerminalSnippets: PendingTerminalSnippet[];
    pendingDomElements: PendingDomElement[];
  } | null>;
  editHistoryIndexRef: RefObject<number | null>;
  activeIdRef: RefObject<string>;
  sendingSessionsRef: RefObject<Record<string, boolean>>;
  workspacePathRef: RefObject<string | null>;
  /** 发送前与磁盘工作区对齐时刷新 Composer 芯片 */
  setWorkspacePath?: Dispatch<SetStateAction<string | null>>;
  activeByWorkspaceRef: RefObject<Record<string, string>>;
  sessionsRef: RefObject<ChatSession[]>;
  composerDraftsRef: RefObject<
    Record<
      string,
      {
        input: string;
        pendingImages: (UserImageAttachment & { id: string })[];
        pendingFiles: PendingFileEntry[];
        pendingTerminalSnippets: PendingTerminalSnippet[];
      }
    >
  >;
  streamContextRef: RefObject<{ sessionId: string; requestId: string } | null>;
  activeStreamRequestIdRef: RefObject<string | null>;
  chainRunningRef: RefObject<boolean>;
  chainDocsInjectedRef: RefObject<boolean>;
  expandInjectedPathsRef: RefObject<string[]>;
  configuredPoolsRef: RefObject<ModelCatalogPools>;
  /** 停止链执行（与 stopChat 共用） */
  stopChainExecution: () => void;
};

export function useChatSend(args: UseChatSendArgs) {
  const argsRef = useRef(args);
  argsRef.current = args;
  /** 本轮用户点了停止：await 返回后勿再覆盖「生成已停止」气泡 */
  const userStoppedRef = useRef(false);

  const stopChat = useCallback(() => {
    const {
      setStopRequested,
      chainRunningRef,
      stopChainExecution,
      activeIdRef,
      chatCtx,
      setSessionSending,
      setMessages,
      messagesRef,
      activeStreamRequestIdRef,
      setActiveStreamRequestId,
    } = argsRef.current;
    userStoppedRef.current = true;
    setStopRequested(true);
    if (chainRunningRef.current) {
      stopChainExecution();
    }
    const sessionId = activeIdRef.current;
    const id = chatCtx.activeRequestIdsRef.current.get(sessionId);
    const api = getDesktop();
    // 与 Cursor 一致：先 abort 后端（含本地 Ollama destroy），再收 UI
    if (id && api?.claudeCodeAbort) void api.claudeCodeAbort(id);
    if (id && api?.localOrchestrationAbort) void api.localOrchestrationAbort(id);
    if (id && api?.hostAgentAbort) {
      void api.hostAgentAbort({ requestId: id, source: "user-stop" });
    }
    if (id && api?.cloudDirectAbort) void api.cloudDirectAbort(id);
    // 立刻去掉 Thinking / busy，避免「钮已恢复但模型还在跑」的错觉
    const messages = messagesRef?.current ?? chatCtx.messagesRef.current;
    const last = messages.at(-1);
    if (last?.role === "assistant" && last.content === "__WAITING__") {
      const next: Msg[] = [
        ...messages.slice(0, -1),
        { ...last, content: "（生成已停止）", requestError: true },
      ];
      setMessages(next);
      chatCtx.syncMessages(next);
      if (sessionId) chatCtx.syncSessionMessages(sessionId, next);
    }
    if (sessionId && !id) setSessionSending?.(sessionId, false);
    if (activeStreamRequestIdRef) activeStreamRequestIdRef.current = null;
    setActiveStreamRequestId?.(null);
    chatCtx.syncActiveStreamRequestId?.(null);
  }, []);

  const sendChat = useCallback(async function sendChat() {
    const {
      navigate,
      chatCtx,
      getCachedSettings,
      resetScrollFollow,
      patchSession,
      persist,
      clearExplicitEmptyChatSessionIf,
      pruneWorkspaceSessions,
      appendLocalChatExchange,
      appendAgentExecEvent,
      runPmDelegationRuntime,
      runParallelDelegation,
      runOrchestrationChain,
      performBulkWriteProject,
      runProjectPreview,
      stemAgentMeta,
      runWorkflowFromWbsRef,
      input,
      pendingImages,
      pendingFiles,
      pendingTerminalSnippets,
      pendingDomElements,
      selectedSkillStems,
      activeId,
      localAgentBasename,
      orchMode,
      orchestratorModels,
      localOllamaTags,
      setInput,
      setPendingImages,
      setPendingFiles,
      setPendingTerminalSnippets,
      setPendingDomElements,
      setSelectedSkillStems,
      setStopRequested,
      setSessionSending,
      setEditComposer,
      setEditHistoryIndex,
      setSessions,
      setMessages,
      messagesRef,
      setActiveStreamRequestId,
      setTerminalOpen,
      setParallelDialogPreset,
      setParallelDialogDefaultTask,
      setParallelDialogOpen,
      sendPayloadOverrideRef,
      editComposerRef,
      editHistoryIndexRef,
      activeIdRef,
      sendingSessionsRef,
      workspacePathRef,
      setWorkspacePath,
      activeByWorkspaceRef,
      sessionsRef,
      composerDraftsRef,
      streamContextRef,
      activeStreamRequestIdRef,
      chainRunningRef,
      chainDocsInjectedRef,
      expandInjectedPathsRef,
      configuredPoolsRef,
    } = argsRef.current;

    const override = sendPayloadOverrideRef.current;
    if (override) sendPayloadOverrideRef.current = null;

    const editDraft = editComposerRef.current;
    const editingFromInline = !override && editHistoryIndexRef.current != null && editDraft != null;

    const text = (override?.text ?? (editingFromInline ? editDraft.input : input)).trim();
    const activePendingImages =
      override?.pendingImages ?? (editingFromInline ? editDraft.pendingImages : pendingImages);
    const activePendingFiles =
      override?.pendingFiles ?? (editingFromInline ? editDraft.pendingFiles : pendingFiles);
    const activePendingTerminal =
      override?.pendingTerminalSnippets ??
      (editingFromInline ? editDraft.pendingTerminalSnippets : pendingTerminalSnippets);
    const activePendingDom =
      override?.pendingDomElements ??
      (editingFromInline ? editDraft.pendingDomElements : pendingDomElements);
    const presetEditCutoff = override?.editCutoff;

    const hasTerminal = activePendingTerminal.length > 0;
    const hasDom = activePendingDom.length > 0;
    const hasFiles = activePendingFiles.length > 0;
    const sendSessionId = activeIdRef.current;
    if (
      (!text &&
        !activePendingImages.length &&
        !activePendingFiles.length &&
        !hasTerminal &&
        !hasDom) ||
      sendingSessionsRef.current[sendSessionId]
    )
      return;
    const wsKeySend = workspaceSessionKey(workspacePathRef.current);
    if (wsKeySend) {
      activeByWorkspaceRef.current = {
        ...activeByWorkspaceRef.current,
        [wsKeySend]: sendSessionId,
      };
    }
    setChatSessionsCache({
      sessions: sessionsRef.current,
      activeId: sendSessionId,
      activeByWorkspace: activeByWorkspaceRef.current,
      workspacePath: workspacePathRef.current,
      composerDrafts: composerDraftsRef.current,
      explicitEmptySessionId: getChatSessionsCache()?.explicitEmptySessionId ?? null,
      localAgentBasename: getChatSessionsCache()?.localAgentBasename,
    });
    const api = getDesktop();
    if (!api) {
      setMessages((m) => [...m, { role: "assistant", content: BROWSER_MODE_CHAT_MESSAGE }]);
      return;
    }
    // 读盘根对齐不阻塞回显：冷启动 RPC 约 100ms，先在下面立刻露出用户气泡。
    // 不一致时静默对齐，无工作区由正常发送路径在回显后阻断。
    const workspaceCheck = (async (): Promise<{ ok: boolean; diskWs: string | null }> => {
      try {
        const diskWs = typeof api.getWorkspace === "function" ? await api.getWorkspace() : null;
        const diskKey = workspaceSessionKey(diskWs);
        if (diskKey && diskKey !== workspaceSessionKey(workspacePathRef.current)) {
          workspacePathRef.current = diskWs;
          setWorkspacePath?.(diskWs);
        }
        return { ok: true, diskWs };
      } catch {
        /* getWorkspace 失败时仍尝试发送，由后续 RPC 报错 */
        return { ok: false, diskWs: null };
      }
    })();
    const sess = sessionsRef.current.find((s) => s.id === sendSessionId);
    if (!sess) return;

    if (text === "/delegation-run") {
      setInput("");
      await runPmDelegationRuntime();
      return;
    }

    const wbsIntent = parseWbsChainIntent(text);
    if (wbsIntent.matched && activePendingImages.length === 0 && !hasTerminal && !hasFiles) {
      setInput("");
      if (wbsIntent.action === "generate-wbs") {
        sendPayloadOverrideRef.current = {
          text: WBS_GENERATE_PM_PROMPT,
          pendingImages: [],
          pendingFiles: [],
          pendingTerminalSnippets: [],
          editCutoff: 0,
        };
        await sendChat();
        return;
      }
      const syncResult = await runWorkflowFromWbsRef.current!({
        quietPickToast: true,
        autoRun: wbsIntent.autoRun,
        recordUserLine: text,
      });
      if (syncResult && !syncResult.ok) {
        // 未找到现有 WBS 时自动降级为生成流程，保留用户原文作为上下文
        sendPayloadOverrideRef.current = {
          text: `${text}\n\n${WBS_GENERATE_PM_PROMPT}`,
          pendingImages: [],
          pendingFiles: [],
          pendingTerminalSnippets: [],
          editCutoff: 0,
        };
        await sendChat();
        return;
      }
      return;
    }

    const parallelIntent = parseParallelIntent(text);
    if (parallelIntent.matched) {
      setInput("");
      if (
        parallelIntent.targetAgents.length >= 2 &&
        activePendingImages.length === 0 &&
        !hasTerminal &&
        !hasFiles
      ) {
        // 有明确的多 Agent 目标 → 直接弹对话框确认后执行
        setParallelDialogPreset(parallelIntent.targetAgents);
        setParallelDialogDefaultTask(parallelIntent.rawTask || undefined);
        setParallelDialogOpen(true);
      } else if (text.startsWith("/parallel")) {
        // 空 /parallel → 弹出选人对话框
        setParallelDialogPreset(undefined);
        setParallelDialogDefaultTask(undefined);
        setParallelDialogOpen(true);
      }
      // 自然语言但 Agent 不足 2 个 → 忽略并行意图，走正常对话
      return;
    }

    if (
      text &&
      activePendingImages.length === 0 &&
      !hasTerminal &&
      !hasFiles &&
      parseChainCommand(text).matched
    ) {
      setInput("");
      const route = resolveAgentForTurn(text, localAgentBasename);
      let chainTitle = sess.title;
      if (sess.history.length === 0) {
        const t = text.trim();
        chainTitle = t.length > 28 ? `${t.slice(0, 28)}…` : t;
      }
      const hist = [...sess.history, { role: "user" as const, content: text, ts: Date.now() }];
      const settings = await getCachedSettings(api);
      const modelLabel = sess.modelId?.trim() || settings.model || "模型";
      const nextSessions = sessionsRef.current.map((s) =>
        s.id === sendSessionId ? { ...s, title: chainTitle, history: hist } : s,
      );
      setSessions(nextSessions);
      sessionsRef.current = nextSessions;
      setMessages(diskToDisplay(hist, modelLabel));
      chatCtx.syncSessions(nextSessions);
      await persist(nextSessions, sendSessionId);
      clearExplicitEmptyChatSessionIf(sendSessionId);
      chatCtx.syncExplicitEmptySessionId(null);
      await pruneWorkspaceSessions(sendSessionId);
      const chainResult = await handleChainChatCommand(text, route.stem, (opts) =>
        runOrchestrationChain({ ...opts, pinnedSessionId: sendSessionId }),
      );
      if (!chainResult.handled) return;
      const histWithReply = [
        ...hist,
        {
          role: "assistant" as const,
          content: chainResult.assistantText,
          ts: Date.now(),
          name: "系统",
          ...(parseChainCommand(text).matched ? { chainRun: true as const } : {}),
        },
      ];
      const finalSessions = sessionsRef.current.map((s) =>
        s.id === sendSessionId ? { ...s, history: histWithReply, title: chainTitle } : s,
      );
      setSessions(finalSessions);
      sessionsRef.current = finalSessions;
      setMessages(diskToDisplay(histWithReply, modelLabel));
      await persist(finalSessions, sendSessionId);
      return;
    }

    // 对齐 Cursor /summarize：界面保留全文；modelHistory 换成摘要+近尾
    if (
      text &&
      activePendingImages.length === 0 &&
      !hasTerminal &&
      !hasFiles &&
      isSummarizeSlashCommand(text)
    ) {
      setInput("");
      const settingsSum = await getCachedSettings(api);
      const modelLabel = sess.modelId?.trim() || settingsSum.model || "模型";
      const packed = summarizeSessionHistory(sess.history);
      if (!packed) {
        await appendLocalChatExchange(activeId, text.trim(), CHAT_SUMMARIZE_TOO_SHORT);
        return;
      }
      const hadCliSession = Boolean(sess.claudeSessionId);
      let notice = packed.notice;
      if (hadCliSession) {
        notice = `${notice}\n${CHAT_SUMMARIZE_CLI_SESSION_RESET}`;
      }
      const ts = Date.now();
      const displayHist: DiskMsg[] = [
        ...sess.history,
        { role: "user", content: text.trim(), ts },
        { role: "assistant", content: notice, name: "系统", ts },
      ];
      const modelHist: DiskMsg[] = packed.modelHistory.map((m) => ({
        role: (m.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
        content: String(m.content || ""),
        ts: typeof m.ts === "number" ? m.ts : ts,
        ...(m.name ? { name: String(m.name) } : {}),
      }));
      const nextSessions = sessionsRef.current.map((s) =>
        s.id === sendSessionId
          ? {
              ...s,
              history: displayHist,
              modelHistory: modelHist,
              modelHistoryCoreLen: modelHist.length,
              ...(hadCliSession ? { claudeSessionId: null } : {}),
            }
          : s,
      );
      setSessions(nextSessions);
      sessionsRef.current = nextSessions;
      setMessages(diskToDisplay(displayHist, modelLabel));
      chatCtx.syncSessions(nextSessions);
      await persist(nextSessions, sendSessionId);
      clearExplicitEmptyChatSessionIf(sendSessionId);
      chatCtx.syncExplicitEmptySessionId(null);
      return;
    }

    if (
      text &&
      activePendingImages.length === 0 &&
      !hasTerminal &&
      !hasFiles &&
      isBulkWriteProjectMessage(text)
    ) {
      setInput("");
      await performBulkWriteProject(text);
      return;
    }

    if (
      text &&
      activePendingImages.length === 0 &&
      !hasTerminal &&
      !hasFiles &&
      isStopPreviewMessage(text)
    ) {
      setInput("");
      const api = getDesktop();
      if (api) {
        const summary = await performStopPreview(api);
        await appendLocalChatExchange(activeId, text, summary);
      }
      return;
    }

    if (
      text &&
      activePendingImages.length === 0 &&
      !hasTerminal &&
      !hasFiles &&
      isOpenTerminalMessage(text)
    ) {
      setInput("");
      setTerminalOpen(true);
      await appendLocalChatExchange(activeId, text, "已在底部打开终端面板，工作目录为当前项目根。");
      return;
    }

    if (
      text &&
      activePendingImages.length === 0 &&
      !hasTerminal &&
      !hasFiles &&
      isProjectPreviewMessage(text)
    ) {
      setInput("");
      await runProjectPreview(text);
      return;
    }

    let attachmentsToSave: UserImageAttachment[] | undefined =
      activePendingImages.length > 0
        ? activePendingImages.map(({ id: _id, ...rest }) => rest)
        : undefined;
    const baseText = text || (attachmentsToSave?.length ? "请结合附图回答。" : "");
    const filesWithContent = activePendingFiles.filter(
      (f) => typeof f.content === "string" && f.content.length > 0,
    );
    const filePrefix = filesWithContent.length
      ? filesWithContent
          .map((f) => `【附件: ${f.name}】\n\`\`\`\n${f.content}\n\`\`\``)
          .join("\n\n") + "\n\n"
      : "";
    const displayLineRaw = buildComposerUserLine(
      filePrefix + baseText,
      activePendingTerminal,
      activePendingDom,
    );
    const atSkill = collectAtSkillStems(displayLineRaw);
    const displayLine = atSkill.text || displayLineRaw;
    const turnSkillStems = dedupeSkillStems([...selectedSkillStems, ...atSkill.stems]);

    const route = resolveAgentForTurn(displayLine, localAgentBasename);

    // Cursor 对齐：输入一提交就清空并回显用户气泡，不等待工作区校验/settings/意图识别/模型解析。
    const optimisticUserMsg = { role: "user" as const, content: displayLine, name: "你" };
    // 同步先挂一个工作态助手回合：后续校验/识别/落盘再慢，也立刻能看到「正在执行」（Cursor 的 Working 状态行）。
    const optimisticAssistantMsg = {
      role: "assistant" as const,
      content: "__WAITING__",
      startedAtMs: Date.now(),
    };
    setInput("");
    setSessionSending(sendSessionId, true);
    userStoppedRef.current = false;
    setStopRequested(false);
    // 回显必须同时写入三处显示源：setSessionSending 会触发上下文回同步，
    // 只写本地 messages 会被 chatCtx 里的旧气泡覆盖（用户气泡要等落盘后才出现）。
    let optimisticMsgs: Msg[] | null = null;
    if (sendSessionId === activeIdRef.current) {
      const base = messagesRef?.current ?? [];
      optimisticMsgs = [...base, optimisticUserMsg, optimisticAssistantMsg];
      setMessages(optimisticMsgs);
      chatCtx.syncMessages?.(optimisticMsgs);
      chatCtx.syncSessionMessages?.(sendSessionId, optimisticMsgs);
    }
    /** 前置校验失败时撤掉乐观工作态，保留用户回显，避免留下永久转圈 */
    const dropOptimisticAssistant = () => {
      if (!optimisticMsgs || sendSessionId !== activeIdRef.current) return;
      const next = optimisticMsgs.filter((msg) => msg !== optimisticAssistantMsg);
      setMessages(next);
      chatCtx.syncMessages?.(next);
      chatCtx.syncSessionMessages?.(sendSessionId, next);
    };

    const wsResult = await workspaceCheck;
    if (wsResult.ok && !workspaceSessionKey(wsResult.diskWs)) {
      setSessionSending(sendSessionId, false);
      if (optimisticMsgs) {
        const rolledBack = optimisticMsgs.filter(
          (msg) => msg !== optimisticUserMsg && msg !== optimisticAssistantMsg,
        );
        setMessages(rolledBack);
        chatCtx.syncMessages?.(rolledBack);
        chatCtx.syncSessionMessages?.(sendSessionId, rolledBack);
        setInput(text);
      }
      toast.error("请先选择工作区", {
        description: "聊天读盘与写盘都依赖当前工作区根目录。",
      });
      return;
    }
    resetScrollFollow();

    const settings = await getCachedSettings(api).catch((error: unknown) => {
      // 气泡已回显，设置读取失败不能把会话卡在「发送中」。
      setSessionSending(sendSessionId, false);
      dropOptimisticAssistant();
      toast.error(error instanceof Error ? error.message : "读取聊天设置失败。");
      return null;
    });
    if (!settings) return;
    // 底栏「通用」/ auto / stem=__general__：普通聊天，禁止走 Agent 注入（工作区强制指令会导致模型用英文复述规范）
    const isGeneralTurn =
      route.stem === "__general__" ||
      route.stem === "general" ||
      (isAutoAgentBasename(localAgentBasename) && route.source !== "slash");
    const isAgentMode =
      !isGeneralTurn && (route.source === "slash" || !isAutoAgentBasename(localAgentBasename));
    const ixModeForTurn = getWorkbenchInteractionMode();
    const editCutoff =
      presetEditCutoff !== undefined
        ? presetEditCutoff
        : editingFromInline
          ? editHistoryIndexRef.current
          : null;
    const turnHistory = editCutoff == null ? sess.history : sess.history.slice(0, editCutoff);
    const lastWork = latestAgentWork(turnHistory);
    const latestWorkflow = turnHistory
      .slice((lastWork?.index ?? -1) + 1)
      .reverse()
      .find((message) => message.role === "assistant" && (message.parallelRun || message.chainRun));
    const parallel = latestWorkflow?.parallelRun;
    const isChainRun = latestWorkflow?.chainRun === true;
    const hasWorkflowRun = Boolean(parallel || isChainRun);
    const proposals = agentProposals(turnHistory);
    const resumableRuns = pendingHostRuns(turnHistory);
    const explicitResumeId = override?.resumeRequestId;
    const explicitRun = explicitResumeId
      ? resumableRuns.find(({ id }) => id === explicitResumeId)
      : undefined;
    if (explicitResumeId && !explicitRun) {
      setSessionSending(sendSessionId, false);
      dropOptimisticAssistant();
      toast.message("当前会话没有这条可继续的任务。请查看原记录。");
      return;
    }
    let pendingAgentTurn =
      explicitRun?.meta ??
      (hasPendingAgentWork(lastWork?.meta || null) ? lastWork?.meta : undefined);
    let pendingRequestId = explicitRun?.id ?? (pendingAgentTurn ? lastWork?.requestId : undefined);
    let originalPrompt =
      pendingAgentTurn?.taskPrompt || explicitRun?.userPrompt || lastWork?.userPrompt || "";
    let pendingAgentIntent = pendingAgentTurn?.originalIntent || classifyTurnIntent(originalPrompt);
    let selectedPlanId = override?.planId;
    const bareContinuation =
      !selectedPlanId &&
      isBareContinuation(baseText || displayLine) &&
      !hasFiles &&
      !hasTerminal &&
      !hasDom &&
      !activePendingImages.length;
    const plainAsk =
      ixModeForTurn === "ask" &&
      isGeneralTurn &&
      !isExplicitToolInvocation(displayLine) &&
      !explicitResumeId &&
      !selectedPlanId &&
      !bareContinuation;
    const submissionId = newLocalId();
    const submissionTs = Date.now();
    const submittedMessage: DiskMsg = {
      role: "user",
      content: displayLine,
      ts: submissionTs,
      agentRequestId: submissionId,
    };
    const needsClassification =
      !plainAsk && !explicitResumeId && !selectedPlanId && !bareContinuation;
    async function appendTaskStatus(
      content: string,
      metadata: Pick<DiskMsg, "parallelRun" | "chainRun"> = {},
    ) {
      try {
        const next = await patchSession(sendSessionId, (session) => ({
          ...session,
          history: [
            ...session.history.filter((message) => message.agentRequestId !== submissionId),
            submittedMessage,
            { role: "assistant", content, ts: Date.now(), ...metadata },
          ],
        }));
        const session = next.find(({ id }) => id === sendSessionId);
        if (session && activeIdRef.current === sendSessionId) {
          setInput("");
          setMessages(diskToDisplay(session.history, session.modelId));
        }
      } catch (error) {
        if (activeIdRef.current === sendSessionId) setInput(text);
        toast.error(error instanceof Error ? error.message : "聊天历史未保存。");
      } finally {
        setSessionSending(sendSessionId, false);
      }
    }

    if (bareContinuation && !hasWorkflowRun && !explicitResumeId && editCutoff == null) {
      setSessionSending(sendSessionId, true);
      try {
        const binding = await api.hostAgentResolveContinuation?.({ sessionId: sendSessionId });
        if (binding?.state === "resumable") {
          const meta: AgentTurnMeta = { ...binding.run, backend: "host", status: "incomplete" };
          pendingAgentTurn = meta;
          pendingRequestId = meta.requestId;
          originalPrompt = meta.taskPrompt || "";
          pendingAgentIntent = meta.originalIntent || classifyTurnIntent(originalPrompt);
          if (!resumableRuns.some(({ id }) => id === binding.run.requestId)) {
            resumableRuns.unshift({
              id: binding.run.requestId,
              meta,
              model: undefined,
              timestamp: undefined,
              userPrompt: originalPrompt,
            });
          }
        } else {
          await appendTaskStatus(
            binding?.state === "completed"
              ? "上一个任务已完成，没有剩余步骤。"
              : binding?.state === "active"
                ? "原任务正在执行，请查看当前进度。"
                : binding?.state === "other-workspace"
                  ? `未完成任务在工作区 ${binding.workspace}。请切回原项目会话。`
                  : binding?.state === "other-workspaces"
                    ? `以下工作区仍有未完成任务。请切回对应的项目会话：${binding.workspaces.join("、")}。`
                    : binding?.state === "other-session"
                      ? "这个工作区的未完成任务在另一个会话。请回到原会话。"
                      : binding?.state === "mcp-outcome-unknown"
                        ? "原任务的 MCP 操作结果待确认，需要先核对外部状态。"
                        : binding
                          ? "当前会话没有未完成的任务。"
                          : "工作台未提供任务恢复接口，请检查 Bridge 版本。",
          );
          return;
        }
      } catch (error) {
        await appendTaskStatus(
          `读取任务记录失败。${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
    }

    let turnPolicy = resolveTurnPolicy({
      displayLine,
      interactionMode: ixModeForTurn,
      isGeneralTurn,
      isNamedAgent: isAgentMode,
      hasPendingAgentWork: Boolean(pendingAgentTurn),
      pendingAgentIntent,
      pendingAgentRequiresWrite: pendingAgentTurn?.requiresWrite,
      semanticContinuation: plainAsk ? false : explicitRun ? true : undefined,
      modelDriven: !plainAsk,
    });
    let readOnlyTurn = !turnPolicy.allowWrites;
    // cmd.stem 在非 Agent 模式下使用无害的标记值 "__auto__"，确保下游代码不报错
    const cmd = isAgentMode
      ? ({ matched: true as const, stem: route.stem, body: route.body } as const)
      : ({ matched: true as const, stem: "__auto__", body: displayLine } as const);
    const turnAgent = isAgentMode ? stemAgentMeta(route.stem) : { agentStem: "", agentLabel: "" };

    let localUserLineFinal = displayLine;
    let cloudUserLineFinal = displayLine;
    let chainCatalogSnippet = "";

    // 手选模型优先；Auto 时：改码偏云、问答偏本地
    const selectedRaw = sess.modelId || settings.model;
    const routeHintForPolicy = (policy: typeof turnPolicy) =>
      settings.modelRouteLock === "local"
        ? ("prefer-local" as const)
        : settings.modelRouteLock === "cloud"
          ? ("prefer-cloud" as const)
          : inferModelRouteHint({
              // Cursor Auto 的分类只选择模型，不决定主 Agent 能否行动。
              allowWrites: policy.modelDriven ? policy.intent === "write" : policy.allowWrites,
              forceDirectChat: policy.forceDirectChat,
              allowTools: policy.allowTools,
              intent: policy.intent,
            });
    let routeHint = routeHintForPolicy(turnPolicy);
    const resolveExecutionModel = () =>
      resolveModelForExecution({
        selectedModel: selectedRaw,
        cloudModels: orchestratorModels,
        localModels: localOllamaTags,
        allCloudModels: configuredPoolsRef.current.cloudModels,
        allLocalModels: configuredPoolsRef.current.localModels,
        // 手选时不传 agentModel，避免 frontmatter 覆盖用户指定
        preferredMode: orchMode,
        routeHint,
        preferredCloudModel: settings.preferredCloudModel,
        preferredLocalModel: settings.preferredLocalModel,
        allowAutoCrossPool:
          settings.modelRouteLock !== "local" && settings.modelRouteLock !== "cloud",
      });
    let resolvedExec = resolveExecutionModel();
    if (!resolvedExec) {
      const cloudEmpty = !(
        configuredPoolsRef.current.cloudModels?.length || orchestratorModels?.length
      );
      const localEmpty = !(
        configuredPoolsRef.current.localModels?.length || localOllamaTags?.length
      );
      const selectedPin =
        selectedRaw && !isAutoModelSelection(selectedRaw) ? String(selectedRaw).trim() : "";
      const inAnyPool =
        !!selectedPin &&
        (configuredPoolsRef.current.cloudModels?.includes(selectedPin) ||
          configuredPoolsRef.current.localModels?.includes(selectedPin) ||
          orchestratorModels?.includes(selectedPin) ||
          localOllamaTags?.includes(selectedPin));
      let errMsg =
        "请先在「设置 → 模型配置」通过「添加云模型」或「配置本地模型」添加至少一个模型。";
      if (selectedPin && !inAnyPool) {
        const wasConfiguredLocally = (settings.localModelCatalog ?? []).includes(selectedPin);
        errMsg = wasConfiguredLocally
          ? configuredPoolsRef.current.localModelError || LOCAL_MODEL_NOT_INSTALLED_ERROR
          : MODEL_NOT_IN_POOL_ERROR;
      } else if (routeHint === "prefer-cloud" && cloudEmpty) errMsg = CLOUD_PROVIDER_REQUIRED_ERROR;
      else if (routeHint === "prefer-local" && localEmpty) errMsg = LOCAL_PROVIDER_REQUIRED_ERROR;
      await appendTaskStatus(errMsg);
      return;
    }

    if (needsClassification && !api.hostAgentClassifyIntent) {
      await appendTaskStatus("语义意图识别接口不可用。请检查工作台连接后重试。");
      return;
    }
    if (needsClassification && !hasWorkflowRun && !editingFromInline && editCutoff == null) {
      try {
        await patchSession(sendSessionId, (session) => ({
          ...session,
          history: [...session.history, submittedMessage],
        }));
      } catch (error) {
        setSessionSending(sendSessionId, false);
        if (sendSessionId === activeIdRef.current) {
          setInput(text);
          setMessages(diskToDisplay(sess.history, sess.modelId));
        }
        toast.error(error instanceof Error ? error.message : "聊天历史未保存。");
        return;
      }
    }
    if (userStoppedRef.current) {
      await appendTaskStatus("已停止本轮。");
      return;
    }
    if (needsClassification) chatCtx.activeRequestIdsRef.current.set(sendSessionId, submissionId);
    const semantic = plainAsk
      ? { ok: true as const, intent: "chat" as const }
      : explicitResumeId || bareContinuation
        ? { ok: true as const, intent: "continue" as const }
        : selectedPlanId
          ? { ok: true as const, intent: "write" as const, planId: selectedPlanId }
          : await api
              .hostAgentClassifyIntent?.({
                requestId: submissionId,
                userLine: baseText || displayLine,
                priorMessages: resolveModelPriorBase(sess, editCutoff)
                  .slice(-6)
                  .map(({ role, content }) => ({ role, content })),
                model: resolvedExec.modelId,
                modelMode: resolvedExec.mode,
                interactionMode: ixModeForTurn,
                hasPendingAgentWork: Boolean(
                  pendingAgentTurn ||
                  resumableRuns.length ||
                  isChainRun ||
                  (parallel && parallel.status !== "succeeded"),
                ),
                hasCompletedAgentWork:
                  lastWork?.completed === true || parallel?.status === "succeeded",
                proposals: proposals.slice(0, 6).map(({ id, objective }) => ({ id, objective })),
                resumableRuns: resumableRuns
                  .slice(0, 8)
                  .map(({ id, meta, userPrompt, model, timestamp }) => ({
                    id,
                    objective: meta.taskPrompt || userPrompt || "",
                    step: (
                      meta.todos?.find((item) => item.status === "in_progress") ??
                      meta.todos?.find((item) => item.status === "pending")
                    )?.title,
                    model,
                    updatedAt:
                      typeof timestamp === "number"
                        ? new Date(timestamp).toLocaleString()
                        : undefined,
                  })),
              })
              .catch((error: unknown) => ({
                ok: false as const,
                error: error instanceof Error ? error.message : String(error),
              }));
    if (chatCtx.activeRequestIdsRef.current.get(sendSessionId) === submissionId) {
      chatCtx.activeRequestIdsRef.current.delete(sendSessionId);
    }
    if (userStoppedRef.current) {
      await appendTaskStatus("已停止意图识别。");
      return;
    }
    if (!semantic?.ok || !semantic.intent) {
      await appendTaskStatus(`意图识别失败。${semantic?.error || "当前模型未能识别任务意图。"}`);
      return;
    }

    if (semantic.clarifyPlan) {
      await appendTaskStatus("这条指令对应的方案不明确。请说一下要执行的方案目标。");
      return;
    }
    if (semantic.clarifyResume) {
      await appendTaskStatus(
        "我还无法确定你指的是哪条旧任务。请说一下任务目标、当前步骤或执行时间。",
      );
      return;
    }
    selectedPlanId = semantic.planId;
    if (selectedPlanId) {
      if (!proposals.some(({ id }) => id === selectedPlanId)) {
        await appendTaskStatus("当前会话中找不到选中的方案。");
        return;
      }
      if (ixModeForTurn !== "agent") {
        await appendTaskStatus("当前模式无法实施此方案。请切回 Agent 模式后发出执行指令。");
        return;
      }
      const boundRun = findPlanExecution(turnHistory, selectedPlanId);
      if (boundRun?.status === "succeeded") {
        await appendTaskStatus("所选方案已执行完毕，可在原执行记录中查看修改和验证结果。");
        return;
      }
      pendingAgentTurn = boundRun;
      pendingRequestId = boundRun?.requestId;
      originalPrompt = boundRun?.taskPrompt || displayLine;
    }
    const continuesRun =
      semantic.intent === "continue" || Boolean(selectedPlanId && pendingRequestId);
    const requestedRunId = explicitResumeId || semantic.resumeRequestId;
    const requestedRun =
      explicitRun ||
      (requestedRunId ? resumableRuns.find(({ id }) => id === requestedRunId) : undefined);
    if (requestedRunId && !requestedRun) {
      await appendTaskStatus("所指任务已完成或当前会话没有对应的未完成运行。");
      return;
    }
    if (continuesRun && !selectedPlanId && (requestedRun || !hasWorkflowRun)) {
      const selected =
        requestedRun ||
        (pendingRequestId
          ? resumableRuns.find(({ id }) => id === pendingRequestId)
          : lastWork?.completed
            ? undefined
            : resumableRuns[0]);
      if (selected) {
        pendingAgentTurn = selected.meta;
        pendingRequestId = selected.id;
        originalPrompt = selected.meta.taskPrompt || selected.userPrompt || "";
        pendingAgentIntent = selected.meta.originalIntent || classifyTurnIntent(originalPrompt);
      }
    }
    if (!requestedRun && !selectedPlanId && continuesRun && hasWorkflowRun) {
      if (ixModeForTurn !== "agent") {
        await appendTaskStatus("切换到 Agent 模式后可继续执行此任务。", {
          ...(parallel ? { parallelRun: parallel } : { chainRun: true }),
        });
        return;
      }
      setInput("");
      if (parallel) {
        if (parallel.status === "succeeded") {
          await appendTaskStatus("上一次并行执行已完成，没有剩余分支。", { parallelRun: parallel });
        } else {
          await runParallelDelegation(parallel.config, {
            id: parallel.id,
            text,
            workspacePath: parallel.workspacePath,
          });
          setSessionSending(sendSessionId, false);
        }
        return;
      }
      if (!api.orchestrationStartChainRun) {
        await appendTaskStatus("任务链恢复接口不可用。");
        return;
      }
      const loaded = await api.orchestrationLoadChain();
      if (!loaded.ok || loaded.state?.runSessionId !== sendSessionId) {
        await appendTaskStatus("未找到属于当前会话的任务链运行。");
        return;
      }
      // 与任务链页 / 快捷触发共用同一执行入口与任务状态
      await runOrchestrationChain({
        pinnedSessionId: sendSessionId,
        resumeOnly: true,
        skipConfirm: true,
        source: "chat-continue",
      });
      setSessionSending(sendSessionId, false);
      return;
    }
    if (
      !requestedRun &&
      !selectedPlanId &&
      continuesRun &&
      !pendingRequestId &&
      lastWork?.completed
    ) {
      await appendTaskStatus("上一个任务已完成，没有剩余步骤。");
      return;
    }
    if (continuesRun && !selectedPlanId && !pendingRequestId) {
      await appendTaskStatus("当前会话没有可继续的任务。");
      return;
    }
    if (
      continuesRun &&
      pendingAgentIntent === "write" &&
      ixModeForTurn !== (pendingAgentTurn?.execution?.interactionMode || "agent")
    ) {
      await appendTaskStatus("切回原任务的执行模式后可继续。");
      return;
    }

    turnPolicy = resolveTurnPolicy({
      displayLine,
      interactionMode: ixModeForTurn,
      isGeneralTurn,
      isNamedAgent: isAgentMode,
      hasPendingAgentWork: Boolean(pendingAgentTurn),
      pendingAgentIntent: selectedPlanId ? "write" : pendingAgentIntent,
      pendingAgentRequiresWrite: pendingAgentTurn?.requiresWrite,
      modelDriven: !plainAsk,
      semanticIntent:
        semantic.intent === "write" || semantic.intent === "run"
          ? "write"
          : semantic.intent === "readonly" || semantic.intent === "tool"
            ? "readonly"
            : "chat",
      semanticContinuation: continuesRun,
      semanticToolInvocation: semantic.intent === "tool",
    });
    if (
      turnPolicy.autoApplyWrites &&
      !continuesRun &&
      (semantic.intent === "write" || semantic.intent === "run")
    ) {
      turnPolicy = { ...turnPolicy, requireAppliedWrite: semantic.intent === "write" };
    }
    readOnlyTurn = !turnPolicy.allowWrites;
    routeHint = routeHintForPolicy(turnPolicy);
    resolvedExec = resolveExecutionModel();
    if (!resolvedExec) {
      await appendTaskStatus("当前模型池没有符合该执行通道的模型。");
      return;
    }

    const mode: OrchMode = resolvedExec.mode;
    const modelId = resolvedExec.modelId;
    const userPinnedModel = Boolean(resolvedExec.userPinned) || !isAutoModelSelection(selectedRaw);

    // 写码工具环：发送前 assert tools（本地必查；云端有缓存 false 也拦）
    const needsToolsGate =
      turnPolicy.allowTools &&
      !turnPolicy.forceDirectChat &&
      (turnPolicy.allowWrites || mode === "local-mcp");
    if (needsToolsGate && typeof api.modelsCapabilities === "function") {
      const cached = getCachedModelCapability(modelId);
      if (cached?.tools === false) {
        const alt = recommendToolsCapableModel(
          [...(localOllamaTags || []), ...(configuredPoolsRef.current.localModels || [])],
          modelId,
        );
        await appendTaskStatus(
          `${modelId} 不支持工具调用。${alt ? `可选 ${alt}，` : "请改选支持工具的模型，"}或使用 Ask 问答。`,
        );
        return;
      }
      if (mode === "local-mcp" || cached?.tools !== true) {
        try {
          const gate = await api.modelsCapabilities({
            action: "assert",
            modelId,
            pool: mode === "local-mcp" ? "local" : "cloud",
            needsTools: true,
          });
          if (gate?.record) {
            rememberModelCapability(modelId, {
              ...(gate.record.capabilities || {}),
              contextLength: gate.record.contextLength ?? undefined,
            });
          }
          if (!gate?.ok) {
            await appendTaskStatus(`工具能力检测失败。${gate?.error || "当前模型未通过检测。"}`);
            return;
          }
        } catch (e) {
          if (mode === "local-mcp") {
            await appendTaskStatus(
              `工具能力检测失败。${e instanceof Error ? e.message : "当前模型未通过检测。"}`,
            );
            return;
          }
        }
      }
    }

    // 只有用户编辑或重发历史消息时才按检查点替换界面历史。
    const historyRewrite =
      editCutoff != null && (editingFromInline || override?.rewriteHistory)
        ? createHistoryRewrite(sess, editCutoff)
        : undefined;
    const displayHistoryBefore = historyRewrite
      ? sess.history.slice(0, historyRewrite.keepUntil)
      : sess.history;
    const clearModelHistory = editCutoff != null;
    const priorBase = resolveModelPriorBase(sess, editCutoff);
    const priorBudget = resolvePriorBudget({
      forceDirectChat: turnPolicy.forceDirectChat,
      allowTools: turnPolicy.allowTools,
      contextLevel: turnPolicy.contextLevel,
    });
    const priorForApi: PriorTurn[] = slimPriorMessagesForApi(
      priorBase
        .filter((m) => {
          // Auto 模式：过滤掉携带 Agent 标签的旧助手回复（避免跨模式污染）
          if (isAgentMode) return true;
          return m.role === "user" || !m.agentStem;
        })
        .map((m) => {
          if (m.role === "user") {
            const t: PriorTurn = { role: "user", content: m.content };
            // Ask/直聊不带历史附图，避免视觉/base64 把输入 token 打爆
            if (m.attachments?.length && !turnPolicy.forceDirectChat) {
              t.attachments = m.attachments;
            }
            return t;
          }
          return { role: "assistant" as const, content: m.content };
        })
        // __general__ 模式：滤除含 workspace-write fence 的旧助手回复，防止历史污染驱动重复写盘
        .filter((m): m is PriorTurn => {
          if (route.stem !== "__general__" || m.role === "user") return true;
          return !/```workspace-write\b[\s\S]*?```/i.test(m.content);
        }),
      priorBudget,
    );

    let visionEnrichedNote: string | undefined;
    if (
      (attachmentsToSave?.length ||
        (!sess?.claudeSessionId && collectPriorUserAttachments(priorForApi).length)) &&
      !modelSupportsChatVision({ orchMode: mode, modelId })
    ) {
      if (api.enrichChatUserLineForImages) {
        try {
          const enriched = await api.enrichChatUserLineForImages({
            userLine: displayLine,
            userAttachments: attachmentsToSave || [],
            orchestratorModel: modelId,
          });
          attachmentsToSave = undefined;
          // 提取 enrichment 追加的描述段（后端已 append 到 userLine 末尾）
          if (enriched.userLine && enriched.userLine !== displayLine) {
            const idx = enriched.userLine.indexOf("\n\n【系统·附图");
            if (idx >= 0) visionEnrichedNote = enriched.userLine.slice(idx);
            else visionEnrichedNote = enriched.userLine.slice(displayLine.length);
          }
        } catch (e) {
          await appendTaskStatus(visionRequiredError(modelId));
          return;
        }
      } else {
        await appendTaskStatus(visionRequiredError(modelId));
        return;
      }
    }

    // 执行通道由实际交互模式/回合策略决定；具名 Agent 只负责人格与上下文元数据。
    // 否则通用 Agent 写任务会绕过 Host，被旧的一次性围栏写入误判为完成。
    const wantsUnifiedAgentLoop = shouldUseUnifiedAgentLoop(turnPolicy);
    if (wantsUnifiedAgentLoop) {
      if (!api.hostAgentPrompt) {
        await appendTaskStatus("Host Agent 工具接口不可用。请检查工作台连接后重试。");
        return;
      }
    } else if (mode === "local-mcp" && !api.localOrchestrationPrompt) {
      await appendTaskStatus("本地 MCP 编排接口不可用。请检查工作台连接后重试。");
      return;
    } else if (!isClaudeCliModel(modelId) && !api.cloudDirectPrompt) {
      await appendTaskStatus("云端直连接口不可用。请检查工作台连接后重试。");
      return;
    }

    if (userStoppedRef.current) {
      await appendTaskStatus("已停止本轮。");
      return;
    }
    const selSnap = getEditorSelectionSnapshot();
    const expandSpecialMentions = async (line: string) => {
      if (!api) return line;
      const { getProblemsSnapshot } = await import("@/lib/problems-snapshot");
      const { getCodebaseInjectPaths } = await import("@/lib/codebase-inject-selection");
      const { getActiveEditorRelPath } = await import("@/lib/active-editor-path");
      const { getWorkbenchInteractionMode } = await import("@/lib/workbench-interaction-mode");
      const { formatProblemsForPrompt } = await import("@/lib/format-problems-for-prompt");
      const { getOpenEditorRelPaths } = await import("@/lib/active-editor-path");
      const problems = getProblemsSnapshot();
      const activePath = getActiveEditorRelPath();
      const openPaths = getOpenEditorRelPaths();
      const preferPaths = [activePath, selSnap?.relPath, ...openPaths].filter(Boolean) as string[];
      const injectPaths = [...getCodebaseInjectPaths()];
      let next = line;
      const ixMode = getWorkbenchInteractionMode();
      // Agent/Ask/Plan：注入 Problems + 打开文件（上下文）
      if (
        (ixMode === "ask" || ixMode === "agent" || ixMode === "plan") &&
        problems.length &&
        !/@problems\b/i.test(next)
      ) {
        const auto = formatProblemsForPrompt(problems, {
          preferPaths,
          maxLines: 12,
        });
        if (auto) next = `${next}\n\n${auto}`;
      }
      if (
        (ixMode === "ask" || ixMode === "agent" || ixMode === "plan") &&
        openPaths.length &&
        !/【打开文件】/.test(next)
      ) {
        next = `${next}\n\n【打开文件】${openPaths.slice(0, 8).join(", ")}`;
      }
      if (!/@[a-zA-Z]/.test(next)) return next;
      try {
        return await expandAtMentionsInUserLine(next, api, {
          selectionText: selSnap?.text,
          selectionPath: selSnap?.relPath,
          selectionRange: selSnap ? `${selSnap.fromLine}-${selSnap.toLine}` : null,
          problems,
          preferPaths,
          codebaseOnlyPaths: injectPaths,
        });
      } catch {
        return next;
      }
    };

    // 非 Agent：普通聊天。仅展开显式 @文件；勿注入「工作区强制指令 / git 快照」整包
    if (!isAgentMode) {
      if (visionEnrichedNote) {
        localUserLineFinal += `\n${visionEnrichedNote}`;
        cloudUserLineFinal = localUserLineFinal;
      }
      localUserLineFinal = await expandSpecialMentions(localUserLineFinal);
      cloudUserLineFinal = localUserLineFinal;
      if (api && /@[a-zA-Z0-9_.\-/]+\.\w+/.test(localUserLineFinal)) {
        try {
          const { expanded } = await expandUserLineWithWorkspaceFiles(api, localUserLineFinal, {
            settings,
            cmd,
            displayLine,
            chainRunning: false,
          });
          localUserLineFinal = expanded;
          cloudUserLineFinal = expanded;
        } catch {
          /* ignore */
        }
      } else if (api && turnPolicy.contextLevel === "slim-product") {
        // 问项目做什么：只附产品事实轻量摘录，不附 Agent 强制指令包
        try {
          const brief = await buildSlimProjectBrief(api);
          if (brief) {
            localUserLineFinal = `${localUserLineFinal}${brief}`;
            cloudUserLineFinal = localUserLineFinal;
          }
        } catch {
          /* ignore */
        }
      }
    }

    if (isAgentMode) {
      if (api.readClaudeAgentMarkdown) {
        try {
          await api.readClaudeAgentMarkdown(`${route.stem}.md`);
        } catch {
          /* ignore */
        }
      }

      // 只读/项目问句：优先 slim 产品摘录，避免 chain-steps / 重附录冒充产品事实
      if (turnPolicy.contextLevel === "slim-product" && !turnPolicy.allowWrites) {
        let slimLine = await expandSpecialMentions(route.body || displayLine);
        try {
          const brief = await buildSlimProjectBrief(api);
          if (brief) slimLine = `${slimLine}${brief}`;
        } catch {
          /* ignore */
        }
        if (visionEnrichedNote) slimLine = `${slimLine}\n${visionEnrichedNote}`;
        localUserLineFinal = slimLine;
        cloudUserLineFinal = slimLine;
      } else {
        const baseForExpand = await expandSpecialMentions(route.body);
        const { expanded: expandedBase, injectedPaths: expandInjectedPaths } =
          await expandUserLineWithWorkspaceFiles(api, baseForExpand, {
            settings,
            cmd,
            displayLine,
            chainRunning: chainRunningRef.current,
          });
        expandInjectedPathsRef.current = expandInjectedPaths || [];
        const routedBase = buildAgentRoutedInstruction(route.stem, expandedBase, mode, {
          mcpChatToolName: settings.mcpChatToolName || undefined,
          mcpListModelsToolName: settings.mcpListModelsToolName || undefined,
        });
        await syncOfficialGenericChains();
        const chainListR = await api.orchestrationListChains?.();
        chainCatalogSnippet = buildAgentChainCatalogMarkdown(
          route.stem,
          chainListR?.ok ? (chainListR.items ?? []) : [],
          [],
        );
        // 链模式：追加真实 docs/ 文件清单（每链第一轮注入一次，避免后续追问重复注入）
        if (chainRunningRef.current && !chainDocsInjectedRef.current) {
          const docsHint = await buildDocsFileListHint(api);
          if (docsHint) {
            chainCatalogSnippet += docsHint;
            chainDocsInjectedRef.current = true;
          }
        }
        localUserLineFinal = visionEnrichedNote
          ? `${chainCatalogSnippet ? `${routedBase}\n\n${chainCatalogSnippet}` : routedBase}\n${visionEnrichedNote}`
          : chainCatalogSnippet
            ? `${routedBase}\n\n${chainCatalogSnippet}`
            : routedBase;
        cloudUserLineFinal = buildSubagentUserLine(route.stem, localUserLineFinal);
      }
    }

    // 续跑：注入上轮 Agent 写盘/验证元数据（逻辑上下文，非占位）
    if (turnPolicy.resumePendingAgentWork) {
      const priorState = formatAgentTurnMetaAppendix(pendingAgentTurn || null);
      const turnAppendix = [originalPrompt ? `【原任务】${originalPrompt}` : "", priorState]
        .filter(Boolean)
        .join("\n\n");
      if (turnAppendix) {
        localUserLineFinal = `${localUserLineFinal}\n\n${turnAppendix}`;
        cloudUserLineFinal = `${cloudUserLineFinal}\n\n${turnAppendix}`;
      }
    }

    // P1：仅选用 Skill 时注入；未选用则跳过（零行为变化）
    let skillSnippet = "";
    if (turnSkillStems.length) {
      skillSnippet = await loadComposerSkillSnippet(api, turnSkillStems);
      if (skillSnippet) {
        // local-mcp / Host 走 userLine；CLI 另经 buildClaudeCodePrompt.skillSnippet
        localUserLineFinal = prependSkillSnippet(localUserLineFinal, skillSnippet);
        cloudUserLineFinal = prependSkillSnippet(cloudUserLineFinal, skillSnippet);
      }
    }

    // 服务器按本轮实际 MCP 依赖检查连接，IDE 内置工具不依赖 MCP 快照。
    void toastMcpHealthIfDegraded(api);

    // 模型主导回合始终注入项目规则；只有具名 Agent 才附加跨 Agent 记忆，
    // 避免普通聊天被其它角色/任务的历史目标污染。
    const contextAppendix =
      turnPolicy.contextLevel === "agent-full"
        ? await loadAgentContextAppendix(api, {
            workspacePath: workspacePathRef.current,
            includeCrossAgentContext: isAgentMode && !turnPolicy.resumePendingAgentWork,
          })
        : "";

    // busy 已在意图识别前打开；此处只清编辑态。
    if (editingFromInline) {
      setEditComposer(null);
    }
    const terminalSnippetsToSave = activePendingTerminal.map(({ id: _id, ...rest }) => rest);
    if (editCutoff != null) {
      setEditHistoryIndex(null);
      editHistoryIndexRef.current = null;
      setEditComposer(null);
    }
    delete composerDraftsRef.current[sendSessionId];
    const sendStarted = submissionTs;
    const resumableRequestId =
      turnPolicy.resumePendingAgentWork && pendingAgentTurn?.backend === "host"
        ? String(pendingRequestId || "").trim()
        : "";
    const planId =
      selectedPlanId || (turnPolicy.resumePendingAgentWork ? pendingAgentTurn?.planId : undefined);
    const taskMetadata = {
      ...(planId ? { planId } : {}),
      originalIntent: turnPolicy.intent,
      requiresWrite: turnPolicy.requireAppliedWrite,
      taskPrompt: turnPolicy.resumePendingAgentWork ? originalPrompt : displayLine,
    };
    const reqId = resumableRequestId || submissionId;
    const userMsg: DiskMsg = {
      ...submittedMessage,
      ...(wantsUnifiedAgentLoop ? { agentRequestId: reqId } : {}),
      ...(attachmentsToSave ? { attachments: attachmentsToSave } : {}),
      ...(terminalSnippetsToSave.length ? { terminalSnippets: terminalSnippetsToSave } : {}),
    };
    let title = sess.title;
    if (displayHistoryBefore.length === 0) {
      const t = displayLine || "图片";
      title = t.length > 28 ? `${t.slice(0, 28)}…` : t;
      // 立即更新 React 会话状态，让页签立刻显示新标题
      setSessions((prev) => {
        const next = prev.map((s) => (s.id === sendSessionId ? { ...s, title } : s));
        sessionsRef.current = next;
        return next;
      });
      chatCtx.syncSessions(sessionsRef.current);
      // 标题只用云端直连；不调用已移除的 Claude CLI
      const _api = getDesktop();
      if (mode === "claude-code" && _api?.cloudDirectPrompt && !isClaudeCliModel(modelId)) {
        const _sid = sendSessionId;
        const _model = modelId;
        const _userLine = displayLine;
        _api
          .cloudDirectPrompt({
            prompt: `为这个编程对话生成一个简洁的标题（3-8个字）。标题要准确反映用户的请求意图。
要求：
- 使用中文
- 只返回标题本身，不要任何额外内容、引号或标点

用户的第一条消息：${_userLine.trim().slice(0, 500)}`,
            model: _model,
            timeoutMs: 15000,
          })
          .then((r) => {
            if (r.ok && r.content?.trim()) {
              const nt = r.content
                .trim()
                .replace(/^["'「」『』\s]|["'「」『』\s]$/g, "")
                .slice(0, 40);
              if (nt) {
                void patchSession(_sid, (s) => ({ ...s, title: nt }));
              }
            }
          })
          .catch(() => {
            /* 保留临时标题 */
          });
      }
    }
    let hist: DiskMsg[] = [...displayHistoryBefore, userMsg];
    const displayBeforeLen = displayHistoryBefore.length;
    const wsKey = workspaceSessionKey(workspacePathRef.current) || null;
    try {
      await patchSession(
        sendSessionId,
        (s) =>
          stampSessionWorkspaceIfMissing(
            {
              ...s,
              title,
              history: hist,
              ...nextModelHistoryPatch(
                s.modelHistory,
                s.modelHistoryCoreLen,
                displayBeforeLen,
                hist,
                { clear: clearModelHistory },
              ),
            },
            workspacePathRef.current,
          ),
        undefined,
        historyRewrite,
      );
    } catch (error) {
      setSessionSending(sendSessionId, false);
      setInput(text);
      if (activeIdRef.current === sendSessionId) setMessages(diskToDisplay(sess.history, modelId));
      toast.error(error instanceof Error ? error.message : "聊天历史未保存。");
      return;
    }
    clearExplicitEmptyChatSessionIf(sendSessionId);
    chatCtx.syncExplicitEmptySessionId(null);
    if (displayHistoryBefore.length === 0) {
      await pruneWorkspaceSessions(sendSessionId);
    }
    if (!editingFromInline) {
      setInput("");
      setPendingImages([]);
      setPendingFiles([]);
      setPendingTerminalSnippets([]);
      setPendingDomElements([]);
      setSelectedSkillStems([]);
    }
    if (sendSessionId === activeIdRef.current) {
      const waitingMsgs: Msg[] = [
        ...diskToDisplay(hist, modelId),
        {
          role: "assistant",
          name: assistantBubbleName(turnAgent, modelId),
          content: "__WAITING__",
          startedAtMs: sendStarted,
          // 流式阶段也标只读，避免 delta 正文被解析成 Edit 卡 / 「本地MCP」
          ...(readOnlyTurn
            ? {
                suppressFileEdits: true,
                ...(turnPolicy.forceDirectChat || !turnPolicy.allowTools
                  ? { localChannel: "direct" as const }
                  : { localChannel: "orch" as const }),
              }
            : {}),
        },
      ];
      setMessages(waitingMsgs);
      chatCtx.syncMessages(waitingMsgs);
      chatCtx.syncSessionMessages(sendSessionId, waitingMsgs);
      queueMicrotask(() => resetScrollFollow());
    }

    chatCtx.activeRequestIdsRef.current.set(sendSessionId, reqId);
    streamContextRef.current = { sessionId: sendSessionId, requestId: reqId };
    activeStreamRequestIdRef.current = reqId;
    setActiveStreamRequestId(reqId);
    chatCtx.syncActiveStreamRequestId(reqId);

    try {
      let res: {
        ok: boolean;
        content?: string;
        error?: string | null;
        aborted?: boolean;
        claudeSessionId?: string;
        usage?: TurnUsage;
        toolWrittenPaths?: string[];
        filePatches?: AgentFilePatch[];
        deferredWritePaths?: string[];
        writeMode?: "ask" | "plan" | "agent";
        writtenPaths?: string[];
        alreadyAppliedPaths?: string[];
        errorType?: string;
        retryable?: boolean;
        truncated?: boolean;
        verified?: boolean;
        todos?: {
          id: string;
          title: string;
          status: "pending" | "in_progress" | "completed";
        }[];
        toolTrace?: {
          tool: string;
          detail?: string;
          path?: string;
          args?: Record<string, unknown>;
          ok?: boolean;
          output?: string;
          exitCode?: number;
        }[];
        rolledBack?: boolean;
        rolledBackPaths?: string[];
        rollbackFailures?: { path: string; error: string }[];
        toolsTrace?: { offered: string[]; called: number };
        checkpointId?: string | null;
        proposal?: AgentTurnMeta["proposal"];
        execution?: AgentTurnMeta["execution"];
      } = { ok: false, content: "", error: "未执行" };
      /** Host / 本地工具直写路径（无 workspace-write 围栏亦可闭环） */
      let hostWrittenPaths: string[] = [];
      let hostAlreadyAppliedPaths: string[] = [];
      let turnFilePatches: AgentFilePatch[] = [];
      let hostVerified: boolean | undefined;
      let hostTodos: NonNullable<AgentTurnMeta["todos"]> = [];
      let hostCheckpointId: string | undefined;
      let hostToolTrace: Array<{
        tool: string;
        detail?: string;
        path?: string;
        args?: Record<string, unknown>;
        ok?: boolean;
        output?: string;
        exitCode?: number;
      }> = [];
      /** Agent 本轮执行后端：cli | host | local（气泡标注） */
      let agentExecBackend: "cli" | "host" | "local" | null = null;
      const isHostAgentBackend = (backend: "cli" | "host" | "local" | null): boolean =>
        backend === "host";
      const basenameOverride = `${cmd.stem}.md`;
      /** 旧执行通道的 MCP 状态说明。Host 在 Bridge 侧检查本轮实际依赖。 */
      let mcpNamesRequiringCli: string[] = [];
      if (!wantsUnifiedAgentLoop && typeof api.readClaudeConfigJson === "function") {
        try {
          const mcpRead = await api.readClaudeConfigJson("mcp.json");
          const ms =
            mcpRead?.ok && mcpRead.data && typeof mcpRead.data === "object"
              ? (mcpRead.data as { mcpServers?: Record<string, unknown> }).mcpServers
              : undefined;
          let healthServers: Record<string, { status?: string }> | null = null;
          if (typeof api.mcpGetHealthSnapshot === "function") {
            try {
              const snap = await api.mcpGetHealthSnapshot();
              healthServers = snap?.snapshot?.servers || null;
            } catch {
              healthServers = null;
            }
          }
          mcpNamesRequiringCli = enabledMcpNamesRequiringCliChannel(ms, healthServers);
        } catch {
          mcpNamesRequiringCli = [];
        }
      }
      const blockHostWhenMcpEnabled = mcpNamesRequiringCli.length > 0;
      const runSelectedModelHostAgent = async () => {
        setLiveExecChannel("host", modelId);
        agentExecBackend = "host";
        const hostPayload = {
          priorMessages: priorTurnsToOrchestrationMessages(priorForApi),
          userLine: cloudUserLineFinal,
          model: modelId,
          modelMode: mode,
          requestId: reqId,
          sessionId: sendSessionId,
          planId,
          taskPrompt: taskMetadata.taskPrompt,
          ...(contextAppendix && turnPolicy.contextLevel === "agent-full"
            ? { contextAppendix }
            : {}),
          allowWrites: turnPolicy.allowWrites,
          autoApplyWrites: turnPolicy.autoApplyWrites,
          readOnlyTurn: !turnPolicy.allowWrites,
          interactionMode: turnPolicy.interactionMode,
          requireAppliedWrite: turnPolicy.autoApplyWrites && turnPolicy.requireAppliedWrite,
          resumePendingAgentWork: turnPolicy.resumePendingAgentWork,
          resumeExistingOnly: Boolean(resumableRequestId),
          resumeState: turnPolicy.resumePendingAgentWork
            ? { todos: pendingAgentTurn?.todos || [] }
            : undefined,
          turnIntent: turnPolicy.intent,
          mcpIntentText: turnPolicy.resumePendingAgentWork ? originalPrompt : displayLine,
          resumeTransientFailure:
            pendingAgentTurn?.retryable === true && Boolean(resumableRequestId),
          contextLevel: turnPolicy.contextLevel,
          ...(turnPolicy.systemConstraint ? { systemConstraint: turnPolicy.systemConstraint } : {}),
        };

        const recoverDurableResult = async (initialError: unknown): Promise<typeof res> => {
          if (!api.hostAgentStatus) {
            throw initialError;
          }
          for (;;) {
            if (userStoppedRef.current) {
              try {
                await api.hostAgentAbort?.({ requestId: reqId, source: "user-stop" });
              } catch {
                // Bridge 恢复后必须把显式停止写入持久化运行记录。
              }
            }
            {
              try {
                const status = await api.hostAgentStatus({ requestId: reqId });
                if (status.exists) {
                  if (
                    status.state === "succeeded" ||
                    status.state === "failed" ||
                    status.state === "cancelled"
                  ) {
                    if (status.result) return status.result as typeof res;
                    return {
                      ok: false,
                      content: "",
                      error: "Host Agent 已结束，但持久化结果缺失。",
                    };
                  }
                } else if (userStoppedRef.current) {
                  return { ok: false, content: "", error: "请求已取消", aborted: true };
                } else {
                  // 断线发生在 Bridge 接收请求之前：相同 requestId 幂等重提交。
                  try {
                    return await api.hostAgentPrompt!(hostPayload);
                  } catch {
                    // 进程可能在重提交后再次重启，回到状态查询。
                  }
                }
              } catch {
                // Bridge 离线期间保持等待，不将任务收束为失败或停止。
              }
            }
            await new Promise((resolve) => window.setTimeout(resolve, 750));
          }
        };

        // 运行记录是唯一可信结果：即使 hostAgentPrompt 的 HTTP 响应迟迟不返回
        // （Bridge 卡住 / 代理半开连接），也要在记录进入终态时立即收束本轮。
        // 否则界面会一直等同一个已完成的请求（日志中曾出现运行 2 分钟结束、前端 10 分钟后才收到）。
        let promptSettled = false;
        const promptTask = api.hostAgentPrompt!(hostPayload).then(
          (value) => {
            promptSettled = true;
            return { kind: "prompt" as const, value };
          },
          async (error: unknown) => {
            promptSettled = true;
            return { kind: "prompt" as const, value: await recoverDurableResult(error) };
          },
        );
        const watchDurableResult = async (): Promise<{
          kind: "durable";
          value: typeof res;
        } | null> => {
          if (!api.hostAgentStatus) return null;
          // 给首次提交留出创建运行记录的时间，避免把「尚未落盘」误判为已完成。
          await new Promise((resolve) => window.setTimeout(resolve, 2_500));
          for (;;) {
            if (promptSettled) return null;
            try {
              const status = await api.hostAgentStatus({ requestId: reqId });
              if (
                status?.exists &&
                status.result &&
                (status.state === "succeeded" ||
                  status.state === "failed" ||
                  status.state === "cancelled")
              ) {
                return { kind: "durable", value: status.result as typeof res };
              }
            } catch {
              // Bridge 离线期间保持等待，由运行记录决定最终状态。
            }
            await new Promise((resolve) => window.setTimeout(resolve, 1_500));
          }
        };
        try {
          const first = await Promise.race([promptTask, watchDurableResult()]);
          if (!first) res = (await promptTask).value;
          else if (first.kind === "durable") res = first.value;
          else res = first.value;
        } catch (e) {
          res = await recoverDurableResult(e);
        }
        hostWrittenPaths = Array.isArray(res.writtenPaths)
          ? [
              ...new Set(
                res.writtenPaths
                  .map((p) =>
                    String(p || "")
                      .trim()
                      .replace(/\\/g, "/"),
                  )
                  .filter(Boolean),
              ),
            ]
          : [];
        hostAlreadyAppliedPaths = Array.isArray(res.alreadyAppliedPaths)
          ? [
              ...new Set(
                res.alreadyAppliedPaths
                  .map((p) =>
                    String(p || "")
                      .trim()
                      .replace(/\\/g, "/"),
                  )
                  .filter(Boolean),
              ),
            ]
          : [];
        hostToolTrace = Array.isArray(res.toolTrace) ? res.toolTrace : [];
        hostVerified = Boolean(res.verified);
        hostTodos = Array.isArray(res.todos) ? res.todos : [];
        hostCheckpointId =
          typeof res.checkpointId === "string" && res.checkpointId.trim()
            ? res.checkpointId.trim()
            : undefined;
        const fromPatches = normalizeWritePatches(res.filePatches);
        if (!fromPatches.length) return;
        for (const p of fromPatches) {
          const checkpoint = p.checkpointBefore ?? p.before;
          if (checkpoint !== undefined)
            stashWorkspaceWriteCheckpoint(p.path, checkpoint, wsResult.diskWs);
        }
        turnFilePatches = mergeAgentFilePatches(turnFilePatches, fromPatches);
      };
      if (isAgentMode) {
        await appendAgentExecEvent({
          agent: cmd.stem,
          mode,
          source: "chat_command",
          phase: "start",
          instruction: route.body || displayLine,
          modelId,
        });
      }

      if (turnPolicy.forceDirectChat || !turnPolicy.allowTools) {
        setLiveExecChannel("direct");
      }

      const useUnifiedHostAgent =
        wantsUnifiedAgentLoop && typeof api.hostAgentPrompt === "function";

      if (useUnifiedHostAgent) {
        await runSelectedModelHostAgent();
      } else if (mode === "local-mcp") {
        setLiveExecChannel("local");
        // 外部 MCP / 直聊兼容路径；普通 Agent 写任务统一走上方 Host 工具闭环。
        let localOrchError: string | null = null;
        if (typeof api.localOrchestrationPrompt === "function") {
          try {
            res = await api.localOrchestrationPrompt({
              priorMessages: priorTurnsToOrchestrationMessages(priorForApi),
              userLine: localUserLineFinal,
              /** 语言/意图只用用户原文，避免摘录里的 .md/docs 污染检测与 tools 误判 */
              languageSourceLine: displayLine,
              userAttachments: attachmentsToSave,
              orchestratorModel: modelId,
              requestId: reqId,
              // 通用对话必须显式 __general__，禁止回落 settings.localAgentBasename 注入 Agent 人格
              agentBasenameOverride: isAgentMode ? basenameOverride : "__general__",
              interactionMode: turnPolicy.interactionMode,
              allowWrites: turnPolicy.allowWrites,
              autoApplyWrites: turnPolicy.autoApplyWrites,
              ...(readOnlyTurn ? { readOnlyTurn: true } : {}),
              ...(turnPolicy.forceDirectChat ? { forceDirectChat: true } : {}),
              ...(turnPolicy.systemConstraint
                ? { systemConstraint: turnPolicy.systemConstraint }
                : {}),
              ...(contextAppendix && isAgentMode && turnPolicy.contextLevel === "agent-full"
                ? { contextAppendix }
                : {}),
            });
            if (res?.ok) {
              agentExecBackend = "local";
              const fromTools = Array.isArray(res.toolWrittenPaths)
                ? res.toolWrittenPaths
                    .map((p) =>
                      String(p || "")
                        .trim()
                        .replace(/\\/g, "/"),
                    )
                    .filter(Boolean)
                : [];
              if (fromTools.length) {
                hostWrittenPaths = [...new Set([...hostWrittenPaths, ...fromTools])];
              }
              const fromPatches = normalizeWritePatches(res.filePatches);
              if (fromPatches.length) {
                for (const p of fromPatches) {
                  const checkpoint = p.checkpointBefore ?? p.before;
                  if (checkpoint !== undefined) {
                    stashWorkspaceWriteCheckpoint(p.path, checkpoint, wsResult.diskWs);
                  }
                }
                turnFilePatches = mergeAgentFilePatches(turnFilePatches, fromPatches);
              }
            } else {
              localOrchError = String(res?.error || "本地模型调用失败");
              res = {
                ok: false,
                content: "",
                error: localOrchError,
                aborted: Boolean(res?.aborted),
              };
            }
          } catch (e) {
            localOrchError = e instanceof Error ? e.message : "本地模型调用异常";
            res = { ok: false, content: "", error: localOrchError };
          }
        } else {
          localOrchError = "localOrchestrationPrompt 不可用（请重启应用以加载桌面 API）";
          res = { ok: false, content: "", error: localOrchError };
        }
        if (!res?.ok && blockHostWhenMcpEnabled) {
          res = {
            ok: false,
            content: "",
            error: mcpCliGateFailureMessage(localOrchError, mcpNamesRequiringCli),
          };
        }
      } else {
        const workspaceDir = await api.getWorkspace();
        const claudeSessionResume = Boolean(sess?.claudeSessionId);
        if (claudeSessionResume) {
          const cliUsage = estimateContextUsage(
            sess.modelHistory?.length ? sess.modelHistory : sess.history,
            {
              contextLength: getCachedContextLength(modelId),
              isLocal: false,
            },
          );
          if (cliUsage.suggestSummarize) {
            toast.message(CHAT_CLI_CONTEXT_HINT, { id: "cli-context-hint", duration: 5_000 });
          }
        }
        let savedImagePaths: string[] | undefined;
        let inlineAttachments = attachmentsToSave;
        if (!claudeSessionResume) {
          const priorImages = collectPriorUserAttachments(priorForApi);
          if (priorImages.length || attachmentsToSave?.length) {
            const merged = mergeInlineAttachments(priorImages, attachmentsToSave);
            inlineAttachments = merged.attachments.length ? merged.attachments : undefined;
          }
        }
        const useInlineVision = Boolean(inlineAttachments?.length);
        if (!useInlineVision && attachmentsToSave?.length && api.saveChatImageAttachments) {
          const saved = await api.saveChatImageAttachments(attachmentsToSave);
          if (saved.ok && saved.paths?.length) savedImagePaths = saved.paths;
        }
        if (wantsUnifiedAgentLoop) {
          res = {
            ok: false,
            content: "",
            error: mcpCliGateFailureMessage(
              "Host Agent 当前不可用，无法连接已启用的 MCP 工具",
              mcpNamesRequiringCli,
            ),
          };
        } else if (isClaudeCliModel(modelId)) {
          res = {
            ok: false,
            content: "",
            error:
              "已移除 Claude CLI。请改用本机模型。不会安装或调用 claude，也不会自动改用 Host 或直聊。",
          };
        } else if (api.cloudDirectPrompt) {
          setLiveExecChannel("direct", modelId);
          let prompt = await buildPlainChatPrompt(
            priorForApi,
            cloudUserLineFinal,
            workspaceDir,
            api,
            { systemConstraint: turnPolicy.systemConstraint || undefined },
          );
          const preReadAppendix = await preReadInstructedWorkspaceFiles(
            api,
            prompt,
            expandInjectedPathsRef.current,
          ).catch(() => "");
          if (preReadAppendix) {
            prompt = `${preReadAppendix}\n\n---\n\n${prompt}`;
          }
          res = await api.cloudDirectPrompt({
            prompt,
            model: modelId,
            requestId: reqId,
          });
        } else {
          res = {
            ok: false,
            content: "",
            error: "无可用发送后端（Claude CLI 已移除）。",
          };
        }
      }
      toastIfLocalOrchestrationHints(res);

      // 用户已点停止：以中止为准，勿用迟到正文盖掉「生成已停止」
      if (userStoppedRef.current) {
        res = {
          ...res,
          ok: false,
          content: "",
          error: "请求已取消",
          aborted: true,
        };
      }

      const resolveAuditChannel = (): string => {
        if (mode === "local-mcp") {
          if (turnPolicy.forceDirectChat || !turnPolicy.allowTools) return "direct";
          return agentExecBackend || "orch";
        }
        return agentExecBackend || "cloud";
      };
      const appendTurnAudit = async (fields: {
        writeParsed?: number;
        writeApplied?: number;
        writeFailed?: number;
        ok: boolean;
        error?: string;
      }) => {
        try {
          const line = formatTurnAuditMessage({
            interactionMode: turnPolicy.interactionMode,
            intent: turnPolicy.intent,
            allowWrites: turnPolicy.allowWrites,
            autoApplyWrites: turnPolicy.autoApplyWrites,
            forceDirectChat: turnPolicy.forceDirectChat,
            modelId,
            channel: resolveAuditChannel(),
            writeParsed: fields.writeParsed ?? 0,
            writeApplied: fields.writeApplied ?? 0,
            writeFailed: fields.writeFailed ?? 0,
            ok: fields.ok,
            error: fields.error,
            latencyMs: Math.max(0, Date.now() - sendStarted),
          });
          await api.logsAppend?.({ level: "INFO", message: line, source: "app" });
        } catch {
          /* 审计失败不阻断 */
        }
      };

      if (!res.ok) {
        // 失败回合：错误进横幅，已完成的工具轨迹仍作为正文证据保留。
        // 禁止把连接错误覆盖到已经执行过的过程上。
        const line = formatAssistantFailure({
          ...res,
          error: String(res.error || "").slice(0, 1200),
        });
        void appendTurnAudit({
          ok: false,
          writeApplied: hostWrittenPaths.length,
          error: String(res.error || line).slice(0, 240),
        });
        const failureStreamEvents = toolTraceToStreamEvents(hostToolTrace);
        const failureTodos = hostTodos.length
          ? hostTodos
          : turnPolicy.resumePendingAgentWork
            ? pendingAgentTurn?.todos || []
            : [];
        const failureWrittenPaths = [
          ...new Set([
            ...hostWrittenPaths,
            ...(turnPolicy.resumePendingAgentWork ? pendingAgentTurn?.writtenPaths || [] : []),
          ]),
        ];
        const failureAlreadyAppliedPaths = [
          ...new Set([
            ...hostAlreadyAppliedPaths,
            ...(turnPolicy.resumePendingAgentWork
              ? pendingAgentTurn?.alreadyAppliedPaths || []
              : []),
          ]),
        ];
        const failureAgentTurn: AgentTurnMeta | undefined =
          agentExecBackend ||
          failureWrittenPaths.length ||
          failureAlreadyAppliedPaths.length ||
          failureTodos.length ||
          failureStreamEvents.length
            ? {
                ...taskMetadata,
                ...(isHostAgentBackend(agentExecBackend)
                  ? { structuredResult: true as const }
                  : {}),
                status: "incomplete",
                ...(res.execution ? { execution: res.execution } : {}),
                ...(isHostAgentBackend(agentExecBackend) ? { requestId: reqId } : {}),
                ...(hostCheckpointId ? { checkpointId: hostCheckpointId } : {}),
                ...(turnFilePatches.length ? { filePatches: turnFilePatches } : {}),
                writtenPaths: failureWrittenPaths,
                ...(failureAlreadyAppliedPaths.length
                  ? { alreadyAppliedPaths: failureAlreadyAppliedPaths }
                  : {}),
                verified: false,
                ...(failureTodos.length ? { todos: failureTodos } : {}),
                ...(agentExecBackend ? { backend: agentExecBackend } : {}),
                ...(failureStreamEvents.length ? { streamEvents: failureStreamEvents } : {}),
                ...(res.retryable === true &&
                (res.errorType === "model-timeout" ||
                  res.errorType === "no-progress" ||
                  res.errorType === "verification-unavailable")
                  ? {
                      requestId: reqId,
                      errorType: res.errorType,
                      retryable: true,
                    }
                  : {}),
              }
            : undefined;
        const completedTodos = failureTodos.filter((item) => item.status === "completed").length;
        const failedTools = failureStreamEvents.filter(
          (event) => event.type === "tool" && event.status === "fail",
        ).length;
        const failureSummary = failureAgentTurn
          ? [
              "执行未完成。",
              failureTodos.length ? `任务进度 ${completedTodos}/${failureTodos.length}。` : "",
              failureWrittenPaths.length
                ? `已保留 ${failureWrittenPaths.length} 个关联文件的续作状态。`
                : "本轮未写入任何文件。",
              failedTools ? `${failedTools} 个工具调用失败，具体原因见失败记录。` : "",
            ]
              .filter(Boolean)
              .join(" ")
          : line;
        hist = [
          ...hist,
          {
            role: "assistant",
            content: [res.content?.trim(), failureSummary].filter(Boolean).join("\n\n"),
            ts: Date.now(),
            latencyMs: Math.max(0, Date.now() - sendStarted),
            requestError: true,
            ...(failureAgentTurn ? { requestErrorDetail: line } : {}),
            billingSource: mode === "local-mcp" ? "local" : "cloud",
            modelId,
            // 失败也如实标通道，避免写盘 tools 失败却显示「本地直聊」
            ...(mode === "local-mcp" && !isHostAgentBackend(agentExecBackend)
              ? {
                  localChannel: (turnPolicy.forceDirectChat || !turnPolicy.allowTools
                    ? "direct"
                    : "orch") as "direct" | "orch",
                }
              : {}),
            ...(!turnPolicy.allowWrites ? { suppressFileEdits: true as const } : {}),
            ...(failureAgentTurn ? { agentTurn: failureAgentTurn } : {}),
            ...turnAgent,
          },
        ];
      } else {
        let reply = res.content || "";
        const structuredResult = isHostAgentBackend(agentExecBackend);
        // Ask：仅 toast 提醒；Agent 自动写盘走硬闭环（禁止 toast 后当成功）
        if (!turnPolicy.autoApplyWrites) {
          maybeToastMissingWorkspaceWrite(reply);
        }
        // 回合策略：Ask/只读意图禁止自动落盘，并剥掉全部写盘载荷（避免 UI 刷文件卡）
        let auto: {
          nextContent: string;
          written: string[];
          failed: string[];
          patches?: import("@/lib/agent-file-patch").AgentFilePatch[];
        } = {
          nextContent: reply,
          written: [],
          failed: [],
          patches: [],
        };
        const replyBeforeWrite = reply;
        if (!turnPolicy.allowWrites) {
          reply = stripAllWorkspaceWritePayloads(reply);
          const { edits: dumpEdits, stripped } = parseChatFileEdits(reply);
          if (dumpEdits.length) {
            reply = stripped.trim() || reply;
          }
          auto = { nextContent: reply, written: [], failed: [] };
        } else if (!turnPolicy.autoApplyWrites || structuredResult) {
          auto = { nextContent: reply, written: [], failed: [] };
        } else {
          auto = await autoAcceptPendingFromAssistantReply(reply, {
            workspaceRoot: wsResult.diskWs,
            alreadyWrittenPaths: hostWrittenPaths,
            alreadyPatches: turnFilePatches,
          });
          reply = auto.nextContent;
          if (auto.patches?.length) {
            turnFilePatches = mergeAgentFilePatches(turnFilePatches, auto.patches);
          }
        }
        // 只读：禁止从正文/脏 git 树合成「本轮写入」
        const pathsFromReply =
          !turnPolicy.allowWrites || structuredResult
            ? []
            : extractWrittenPathsFromAgentContent(reply);
        let writtenForTurn = !turnPolicy.allowWrites
          ? []
          : [
              ...new Set(
                [...hostWrittenPaths, ...auto.written, ...pathsFromReply].filter(
                  isPlausibleWorkspaceRelPath,
                ),
              ),
            ];
        // Finalize：只读回合禁止 ingest 落盘；Agent 自动落盘走 detailed + 硬闭环
        const ingest = structuredResult
          ? { text: reply, written: [], failed: [], patches: [] }
          : await ingestWorkspaceWritesDetailed(
              api,
              reply || "（助手未返回可见正文）",
              toastIngestWorkspaceHint,
              { allowApply: turnPolicy.autoApplyWrites },
            );
        if (ingest.written.length) {
          writtenForTurn = [...new Set([...writtenForTurn, ...ingest.written])];
        }
        if (ingest.patches?.length) {
          turnFilePatches = mergeAgentFilePatches(turnFilePatches, ingest.patches);
        }
        if (ingest.failed.length) {
          auto = {
            ...auto,
            failed: [...new Set([...auto.failed, ...ingest.failed])],
          };
        }
        let displayContent =
          stripLargeAssistantArtifacts(ingest.text) || reply || "（助手未返回可见正文）";
        if (!turnPolicy.allowWrites) {
          displayContent = sanitizeReadonlyAssistantContent(displayContent);
        }

        // 仅真实变更意图才强制「至少写 1 个文件」；咨询/方案口述对齐 Cursor，零写入不算失败
        const requireAppliedWrite =
          Boolean(turnPolicy.autoApplyWrites) && turnPolicy.intent === "write";
        const closeLoop = assertAgentWriteCloseLoop({
          allowWrites: turnPolicy.allowWrites,
          autoApplyWrites: turnPolicy.autoApplyWrites,
          replyRaw: replyBeforeWrite,
          written: writtenForTurn,
          alreadyApplied: hostAlreadyAppliedPaths,
          failed: auto.failed,
          requireAppliedWrite,
        });
        const writeParsed =
          closeLoop.parsed ||
          (turnPolicy.allowWrites
            ? parseWorkspaceWriteItemsFromBubble(replyBeforeWrite).length
            : 0);

        void appendTurnAudit({
          writeParsed,
          writeApplied: writtenForTurn.length,
          writeFailed: auto.failed.length,
          ok: closeLoop.ok && Boolean(res.ok),
          error: closeLoop.ok ? undefined : closeLoop.error,
        });

        if (!closeLoop.ok) {
          // 对齐 Cursor：硬失败可 toast / 标红，但必须保留助手正文，禁止用错误文案整段替换气泡
          toast.error(closeLoop.error, { duration: 10_000 });
          hist = [
            ...hist,
            {
              role: "assistant",
              content: displayContent,
              ts: Date.now(),
              requestError: true,
              requestErrorDetail: closeLoop.error,
              billingSource: mode === "local-mcp" ? "local" : "cloud",
              modelId,
              ...(mode === "local-mcp" ? { localChannel: "orch" as const } : {}),
              ...turnAgent,
            },
          ];
          await patchSession(sendSessionId, (s) => ({
            ...s,
            history: hist,
            ...nextModelHistoryPatch(
              s.modelHistory,
              s.modelHistoryCoreLen,
              displayBeforeLen,
              hist,
              { clear: clearModelHistory },
            ),
            modelId,
          }));
          if (sendSessionId === activeIdRef.current) {
            setMessages(diskToDisplay(hist, modelId));
          }
          const errMsgs = diskToDisplay(hist, modelId);
          chatCtx.syncMessages(errMsgs);
          chatCtx.syncSessionMessages(sendSessionId, errMsgs);
          return;
        }

        // 对齐 Cursor：成功写盘不弹常驻 toast；仅登记路径供「查看改动」/底栏，安静刷新
        if (writtenForTurn.length && turnPolicy.allowWrites) {
          toastWorkspaceWriteSuccess("", {
            writtenPaths: writtenForTurn,
            checkpointId: hostCheckpointId,
            quiet: true,
          });
        }
        if (auto.failed.length) {
          toast.error(
            `${auto.failed.length} 个文件未能自动应用：${auto.failed.slice(0, 3).join(", ")}${auto.failed.length > 3 ? "…" : ""}`,
            { duration: 8000 },
          );
        }
        const verifiedForTurn =
          hostVerified === true ||
          (!structuredResult && /测试[：:].*已跑|· verified|\d+ passed/i.test(displayContent));
        const executedEvents = toolTraceToStreamEvents(hostToolTrace);
        let streamEvents = structuredResult
          ? executedEvents
          : mergeStreamEvents(
              executedEvents,
              extractStreamEventsFromContent(reply),
              extractStreamEventsFromContent(displayContent),
            );
        const summary = buildShortAgentSummary(writtenForTurn, verifiedForTurn, displayContent);
        // Cursor 执行反馈：有实写 / Agent 通道 / 执行报告 → 统一整形（云端 fence 与本地同模板）
        if (
          !structuredResult &&
          turnPolicy.allowWrites &&
          (writtenForTurn.length ||
            agentExecBackend ||
            getWorkbenchInteractionMode() === "agent" ||
            looksLikeAgentTurnReport(displayContent))
        ) {
          const shaped = shapeAgentTurnDisplay({
            content: displayContent,
            streamEvents,
            writtenPaths: writtenForTurn,
            verified: verifiedForTurn,
            summary,
          });
          displayContent = shaped.content;
          streamEvents = shaped.streamEvents;
        }
        // Cursor 体感：Agent Bash/run_command 回显到底栏终端（不重跑）
        if (turnPolicy.allowWrites && getWorkbenchInteractionMode() === "agent") {
          const fromTrace = hostToolTrace
            .filter((t) => /^(run_command|run_tests)$/i.test(String(t.tool || "")))
            .map((t) => ({
              command: String(t.detail || t.args?.command || "").trim(),
              output: String(t.output || ""),
              ok: t.ok !== false,
            }))
            .filter((r) => r.command);
          const fromEvents = (streamEvents || [])
            .filter((e) => /^(Bash|Ran|run_command|run_tests)$/i.test(String(e.name || "")))
            .map((e) => ({
              command: String(e.arg || "").trim(),
              output: String(e.output || ""),
              ok: e.status !== "fail",
            }))
            .filter((r) => r.command);
          const seen = new Set<string>();
          const runs = [...fromTrace, ...fromEvents].filter((r) => {
            if (seen.has(r.command)) return false;
            seen.add(r.command);
            return true;
          });
          if (runs.length) {
            void echoAgentRunsInWorkbenchTerminal(runs);
          }
        }
        const mcpUsed = eventsHaveMcpTool(streamEvents, hostToolTrace);
        // 只读问答不写 agentTurn；只读但进了工具环时保留后端与 MCP 轨迹（写盘路径另由 suppressFileEdits 丢掉）
        const attachAgentTurn =
          (turnPolicy.allowWrites &&
            (agentExecBackend ||
              writtenForTurn.length ||
              hostAlreadyAppliedPaths.length ||
              streamEvents.length ||
              mcpUsed)) ||
          (!turnPolicy.allowWrites &&
            turnPolicy.allowTools &&
            (Boolean(agentExecBackend) || streamEvents.length > 0 || mcpUsed));
        const localChannel: DiskMsg["localChannel"] =
          mode === "local-mcp" && res?.ok
            ? turnPolicy.forceDirectChat || !turnPolicy.allowTools
              ? "direct"
              : isHostAgentBackend(agentExecBackend)
                ? undefined
                : "orch"
            : undefined;
        const turnUsage = resolveTurnUsage(res?.usage, hist, displayContent);
        // 规则分桶：复用缓存的注入片段实测字数（无注入则不写）
        let rulesSnippetForParts = "";
        try {
          rulesSnippetForParts = (await loadProjectRulesSnippet(api)) || "";
        } catch {
          rulesSnippetForParts = "";
        }
        const contextParts = buildContextParts({
          rulesSnippet: rulesSnippetForParts,
          streamEvents,
          toolTrace: hostToolTrace,
        });
        const toolsTraceRaw =
          res &&
          typeof res === "object" &&
          res.toolsTrace &&
          typeof res.toolsTrace === "object" &&
          Array.isArray(res.toolsTrace.offered)
            ? {
                offered: res.toolsTrace.offered.map(String).filter(Boolean),
                called: Math.max(0, Number(res.toolsTrace.called) || 0),
              }
            : undefined;
        const am: DiskMsg = {
          role: "assistant",
          content: displayContent,
          ts: Date.now(),
          latencyMs: Math.max(0, Date.now() - sendStarted),
          billingSource: mode === "local-mcp" ? "local" : "cloud",
          modelId,
          usage: turnUsage,
          ...(contextParts ? { contextParts } : {}),
          ...(!turnPolicy.allowWrites ? { suppressFileEdits: true } : {}),
          ...(localChannel ? { localChannel } : {}),
          ...(toolsTraceRaw ? { toolsTrace: toolsTraceRaw } : {}),
          ...(attachAgentTurn
            ? {
                agentTurn: {
                  ...taskMetadata,
                  ...(structuredResult ? { structuredResult: true as const } : {}),
                  status: res.truncated ? "incomplete" : "succeeded",
                  ...(res.proposal && !res.truncated ? { proposal: res.proposal } : {}),
                  ...(res.execution ? { execution: res.execution } : {}),
                  ...(isHostAgentBackend(agentExecBackend) ? { requestId: reqId } : {}),
                  writtenPaths: writtenForTurn,
                  ...(hostAlreadyAppliedPaths.length
                    ? { alreadyAppliedPaths: hostAlreadyAppliedPaths }
                    : {}),
                  ...(turnFilePatches.length ? { filePatches: turnFilePatches } : {}),
                  ...(hostCheckpointId ? { checkpointId: hostCheckpointId } : {}),
                  verified: verifiedForTurn,
                  ...(hostTodos.length ? { todos: hostTodos } : {}),
                  ...(agentExecBackend ? { backend: agentExecBackend } : {}),
                  ...(mcpUsed ? { mcpUsed: true } : {}),
                  ...(streamEvents.length ? { streamEvents } : {}),
                  ...(summary ? { summary } : {}),
                  ...(() => {
                    const turnFooter = snapshotComposerTurnFooter(
                      writtenForTurn.map((path) => {
                        const patch = turnFilePatches.find((p) => p.path === path);
                        if (!patch || (patch.before == null && patch.after == null)) {
                          return { path };
                        }
                        const stats = buildLineDiffPreview(
                          patch.before || "",
                          patch.after || "",
                          8,
                          { allowFullAdd: !patch.before },
                        );
                        return {
                          path,
                          added: stats.added,
                          removed: stats.removed,
                        };
                      }),
                    );
                    resetLiveComposerTurnSignals();
                    return turnFooter ? { turnFooter } : {};
                  })(),
                },
              }
            : {}),
          ...turnAgent,
        };
        hist = [...hist, am];
        void autoSaveChainFromReply(api, reply).then((r) => {
          if (r.saved) {
            notifyAutoSavedChain(
              { stepCount: r.stepCount, chainName: r.chainName, wbsPath: r.wbsPath },
              () => navigate({ to: "/chains", search: { q: "WBS" } }),
            );
          }
        });
      }
      await patchSession(sendSessionId, (s) => ({
        ...s,
        history: hist,
        ...nextModelHistoryPatch(s.modelHistory, s.modelHistoryCoreLen, displayBeforeLen, hist, {
          clear: clearModelHistory,
        }),
        modelId,
        ...(res.claudeSessionId ? { claudeSessionId: res.claudeSessionId } : {}),
      }));
      if (sendSessionId === activeIdRef.current) {
        setMessages(diskToDisplay(hist, modelId));
      }
      // 即使组件卸载，仍通过上下文同步最终消息，以便返回时恢复
      const finalMsgs = diskToDisplay(hist, modelId);
      chatCtx.syncMessages(finalMsgs);
      chatCtx.syncSessionMessages(sendSessionId, finalMsgs);
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      const normalized = normalizeRpcErrorMessage(raw) || raw;
      const userCancel =
        isRpcUserAbortError(e) ||
        normalized === RPC_REQUEST_CANCELLED ||
        normalized === "生成已停止";
      // 仅用户取消可静默收束；中断/桥离线/其它错误一律硬展示（禁 Failed to fetch 兜底软化）
      const quietStop = userCancel;
      const display = quietStop
        ? formatAssistantFailure({ aborted: true, error: normalized })
        : formatAssistantFailure({ error: normalized });
      const liveMessages =
        chatCtx.perSessionMessagesRef.current[sendSessionId] ||
        (sendSessionId === activeIdRef.current ? chatCtx.messagesRef.current : []);
      const preserved: {
        content: string;
        requestError: boolean;
        requestErrorDetail?: string;
        agentTurn?: unknown;
        localChannel?: "direct" | "orch";
      } = quietStop
        ? { content: display, requestError: false as const }
        : buildInterruptedAssistantMessage(liveMessages, display);
      hist = [
        ...hist,
        {
          role: "assistant",
          content: preserved.content,
          ts: Date.now(),
          latencyMs: Math.max(0, Date.now() - sendStarted),
          requestError: !quietStop,
          ...(preserved.requestErrorDetail
            ? { requestErrorDetail: preserved.requestErrorDetail }
            : {}),
          ...(preserved.agentTurn ? { agentTurn: preserved.agentTurn as AgentTurnMeta } : {}),
          ...(preserved.localChannel ? { localChannel: preserved.localChannel } : {}),
          billingSource: mode === "local-mcp" ? "local" : "cloud",
          modelId,
          ...turnAgent,
        },
      ];
      await patchSession(sendSessionId, (s) => ({
        ...s,
        history: hist,
        ...nextModelHistoryPatch(s.modelHistory, s.modelHistoryCoreLen, displayBeforeLen, hist, {
          clear: clearModelHistory,
        }),
        modelId,
      }));
      if (sendSessionId === activeIdRef.current) {
        setMessages(diskToDisplay(hist, modelId));
      }
      const errorMsgs = diskToDisplay(hist, modelId);
      chatCtx.syncMessages(errorMsgs);
      chatCtx.syncSessionMessages(sendSessionId, errorMsgs);
      if (!quietStop) toast.error(normalized);
    } finally {
      clearLiveExecChannel();
      await appendAgentExecEvent({
        agent: cmd.stem,
        mode,
        source: "chat_command",
        phase: "end",
        instruction: route.body || displayLine,
        modelId,
      });
      chatCtx.activeRequestIdsRef.current.delete(sendSessionId);
      if (streamContextRef.current?.sessionId === sendSessionId) {
        streamContextRef.current = null;
      }
      activeStreamRequestIdRef.current = null;
      setActiveStreamRequestId(null);
      // 即使 ChatPage 已卸载，也同步到上下文让 GlobalChatPanel 知道流已结束
      chatCtx.syncActiveStreamRequestId(null);
      setSessionSending(sendSessionId, false);
      await pruneWorkspaceSessions(activeIdRef.current);
    }
  }, []);

  const resendUserMessageImpl = useCallback(
    async (historyIndex: number) => {
      const {
        globalModel,
        resetScrollFollow,
        sendPayloadOverrideRef,
        activeIdRef,
        sessionsRef,
        setEditHistoryIndex,
        setMessages,
      } = argsRef.current;
      const sessionId = activeIdRef.current;
      const sess = sessionsRef.current.find((s) => s.id === sessionId);
      const msg = sess?.history[historyIndex];
      if (!msg || msg.role !== "user") return;

      const restored = restoreUserMsgToComposer(msg);
      const ml = sess.modelId?.trim() || globalModel || "模型";
      setEditHistoryIndex(null);
      setMessages(diskToDisplay(sess.history.slice(0, historyIndex), ml));
      sendPayloadOverrideRef.current = {
        text: restored.input,
        pendingImages: restored.attachments,
        pendingFiles: [],
        pendingTerminalSnippets: restored.terminalSnippets,
        editCutoff: historyIndex,
        rewriteHistory: true,
      };
      resetScrollFollow();
      await sendChat();
    },
    [sendChat],
  );

  return { sendChat, stopChat, resendUserMessageImpl };
}
