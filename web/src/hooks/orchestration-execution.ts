import { createContext, useContext } from "react";

import type { Ctx } from "@/hooks/use-orchestration-execution";

export const OrchestrationContext = createContext<Ctx | null>(null);

const ORCHESTRATION_FALLBACK: Ctx = {
  chainRunning: false,
  chainStatusBadge: { label: "链：—", tone: "neutral" },
  sessionRevision: 0,
  runOrchestrationChain: async () => {},
  stopChainExecution: () => {},
  refreshChainStatusBadge: async () => {},
  syncExecutionState: async () => false,
};

export function useOrchestrationExecution() {
  const ctx = useContext(OrchestrationContext);
  return ctx ?? ORCHESTRATION_FALLBACK;
}

/** 聊天页订阅会话磁盘变更（含后台任务链写入） */
export function useChatSessionRevision() {
  const { sessionRevision } = useOrchestrationExecution();
  return sessionRevision;
}
