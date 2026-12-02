import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation } from "@tanstack/react-router";
import { getDesktop } from "@/lib/desktop-api";
import { useDesktopReady } from "@/hooks/desktop-ready";
import { syncOfficialGenericChains } from "@/lib/sync-official-chains";
import { buildChainWorkflowBadge, type ChainWorkflowBadge } from "@/lib/chain-workflow-badge";
import {
  requestStopChainExecution,
  runOrchestrationChainInBackground,
  setChainRunningFromServer,
  type ChainRunOptions,
} from "@/lib/orchestration-chain-runner";
import {
  isAutoSelfLearningEnabled,
  runAutomatedSelfLearningAfterChain,
} from "@/lib/automated-self-learning";

import { OrchestrationContext } from "@/hooks/orchestration-execution";

export type ChainStatusBadge = ChainWorkflowBadge;

export type Ctx = {
  chainRunning: boolean;
  chainStatusBadge: ChainStatusBadge;
  sessionRevision: number;
  runOrchestrationChain: (opts?: ChainRunOptions) => Promise<void>;
  stopChainExecution: () => void;
  refreshChainStatusBadge: (opts?: { running?: boolean }) => Promise<void>;
  /** 从 Bridge 服务端拉取执行中/暂停状态（切换页签后应立即调用） */
  syncExecutionState: () => Promise<boolean>;
};

/** SSR / HMR 模块热重载间隙：避免 Provider 未挂载时整页崩溃 */
export function OrchestrationExecutionProvider({ children }: { children: ReactNode }) {
  const desktopReady = useDesktopReady();
  const location = useLocation();
  const [chainRunning, setChainRunning] = useState(false);
  const chainRunningRef = useRef(false);
  const [sessionRevision, setSessionRevision] = useState(0);
  const [chainStatusBadge, setChainStatusBadge] = useState<ChainStatusBadge>({
    label: "链：检查中",
    tone: "neutral",
  });

  const selfLearningBusyRef = useRef(false);
  const wasRunningRef = useRef(false);

  const maybeRunSelfLearning = useCallback(async () => {
    if (selfLearningBusyRef.current || !isAutoSelfLearningEnabled()) return;
    const api = getDesktop();
    if (!api?.orchestrationLoadChain || !api.loadChatSessions || !api.saveChatSessions) return;
    try {
      const loaded = await api.orchestrationLoadChain();
      if (!loaded.ok || loaded.state?.status !== "completed") return;
      const runSt = api.orchestrationGetChainRunStatus
        ? await api.orchestrationGetChainRunStatus()
        : null;
      const pinnedId = runSt?.pinnedSessionId || null;
      const disk = await api.loadChatSessions();
      const sessionId = pinnedId || disk.activeId;
      const session = disk.sessions.find((s) => s.id === sessionId);
      if (!session) return;
      selfLearningBusyRef.current = true;
      const listed = await api.orchestrationListChains?.();
      const chainId = runSt?.activeChainId || listed?.activeChainId || null;
      const settings = await api.getChatSettings();
      const { diskMsgs } = await runAutomatedSelfLearningAfterChain(api, {
        orchestrationMode: settings.orchestrationMode === "local-mcp" ? "local-mcp" : "claude-code",
        sessionModelId: session.modelId || settings.model || "",
        chainState: loaded.state,
        chainId,
      });
      if (!diskMsgs.length) return;
      const nextSessions = disk.sessions.map((s) =>
        s.id === sessionId
          ? {
              ...s,
              history: [
                ...s.history,
                ...diskMsgs.map((m) => ({
                  role: m.role,
                  content: m.content,
                  ts: m.ts,
                  ...(m.latencyMs != null ? { latencyMs: m.latencyMs } : {}),
                  ...(m.requestError ? { requestError: true } : {}),
                })),
              ],
            }
          : s,
      );
      await api.saveChatSessions({ activeId: disk.activeId, sessions: nextSessions });
      setSessionRevision((v) => v + 1);
    } catch {
      /* ignore */
    } finally {
      selfLearningBusyRef.current = false;
    }
  }, []);

  const applyRunning = useCallback(
    (running: boolean) => {
      const wasRunning = wasRunningRef.current;
      chainRunningRef.current = running;
      wasRunningRef.current = running;
      setChainRunning(running);
      setChainRunningFromServer(running);
      if (wasRunning && !running) {
        void maybeRunSelfLearning();
      }
    },
    [maybeRunSelfLearning],
  );

  const refreshChainStatusBadge = useCallback(async (opts?: { running?: boolean }) => {
    const api = getDesktop();
    if (!api?.orchestrationLoadChain) {
      setChainStatusBadge({ label: "链：不可用", tone: "neutral" });
      return;
    }
    const running = opts?.running ?? chainRunningRef.current;
    try {
      const loaded = await api.orchestrationLoadChain();
      const st = loaded.ok ? loaded.state : null;
      // 两种模式的进度都优先来自本次 run 确认过的计划，没有计划时退回流程步骤
      const runSteps = st?.plan?.length ? st.plan : st?.steps;
      const total = Array.isArray(runSteps) ? runSteps.length : 0;
      const idx = st?.currentIndex ?? 0;

      let lastError: string | null = null;
      if (api.orchestrationGetChainRunStatus) {
        try {
          const runSt = await api.orchestrationGetChainRunStatus();
          lastError = runSt?.lastError ?? null;
        } catch {
          /* ignore */
        }
      }

      setChainStatusBadge(
        buildChainWorkflowBadge({
          total,
          currentIndex: idx,
          running,
          lastError,
          loaded: loaded.ok && total > 0,
        }),
      );
    } catch {
      setChainStatusBadge({ label: "链：状态读取失败", tone: "neutral" });
    }
  }, []);

  const syncExecutionState = useCallback(async (): Promise<boolean> => {
    const api = getDesktop();
    if (!api?.orchestrationGetChainRunStatus) {
      await refreshChainStatusBadge({ running: false });
      return false;
    }
    try {
      const st = await api.orchestrationGetChainRunStatus();
      const running = Boolean(st?.ok && st.running);
      applyRunning(running);
      await refreshChainStatusBadge({ running });
      return running;
    } catch {
      await refreshChainStatusBadge({ running: chainRunningRef.current });
      return chainRunningRef.current;
    }
  }, [applyRunning, refreshChainStatusBadge]);

  /** 挂载 / 路由切换 / 页签可见：立即从服务端同步，不依赖模块级缓存 */
  useEffect(() => {
    if (!desktopReady) return;
    void syncOfficialGenericChains();
    void syncExecutionState();
  }, [desktopReady, location.pathname, syncExecutionState]);

  useEffect(() => {
    if (!desktopReady) return;
    const api = getDesktop();
    if (!api?.orchestrationGetChainRunStatus) return;

    const onWake = () => {
      if (document.hidden) return;
      void syncExecutionState();
    };

    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    const off = api.onOrchestrationChainStatus?.(() => {
      void syncExecutionState();
    });

    const intervalMs = chainRunning ? 800 : 2200;
    const timer = window.setInterval(() => {
      void syncExecutionState();
    }, intervalMs);

    return () => {
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
      off?.();
      window.clearInterval(timer);
    };
  }, [desktopReady, chainRunning, syncExecutionState]);

  useEffect(() => {
    if (!desktopReady) return;
    const api = getDesktop();
    if (!api?.onChatSessionsChanged) return;
    const off = api.onChatSessionsChanged(() => {
      setSessionRevision((v) => v + 1);
    });
    return () => {
      off?.();
    };
  }, [desktopReady]);

  const runOrchestrationChain = useCallback(
    async (opts?: ChainRunOptions) => {
      const result = await runOrchestrationChainInBackground(opts);
      // 启动失败（缺少运行输入 / 连接断开）时不要假装进入 running，交给服务端状态校正
      if (result.started) {
        applyRunning(true);
        await refreshChainStatusBadge({ running: true });
      }
      void syncExecutionState();
    },
    [applyRunning, refreshChainStatusBadge, syncExecutionState],
  );

  const stopChainExecution = useCallback(() => {
    requestStopChainExecution();
    void syncExecutionState();
  }, [syncExecutionState]);

  return (
    <OrchestrationContext.Provider
      value={{
        chainRunning,
        chainStatusBadge,
        sessionRevision,
        runOrchestrationChain,
        stopChainExecution,
        refreshChainStatusBadge,
        syncExecutionState,
      }}
    >
      {children}
      <Suspense fallback={null}>
        <LazyChainPlanPreviewHost />
      </Suspense>
    </OrchestrationContext.Provider>
  );
}

const LazyChainPlanPreviewHost = lazy(() =>
  import("@/components/chain-plan-preview-host").then((m) => ({
    default: m.ChainPlanPreviewHost,
  })),
);
