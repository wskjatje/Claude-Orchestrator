import { createContext, useContext } from "react";

import type { WorkbenchTerminalBridgeValue } from "@/contexts/workbench-terminal-bridge-context";

export const WorkbenchTerminalBridgeContext = createContext<WorkbenchTerminalBridgeValue | null>(
  null,
);

export function useWorkbenchTerminalBridge() {
  const ctx = useContext(WorkbenchTerminalBridgeContext);
  if (!ctx) {
    throw new Error(
      "useWorkbenchTerminalBridge must be used within WorkbenchTerminalBridgeProvider",
    );
  }
  return ctx;
}

export function useWorkbenchTerminalBridgeOptional() {
  return useContext(WorkbenchTerminalBridgeContext);
}

/** 等待终端就绪后发送命令（聊天触发 → 底部终端执行） */
export async function runCommandInWorkbenchTerminal(
  bridge: Pick<
    WorkbenchTerminalBridgeValue,
    "runInActiveTerminal" | "ensureTerminalSession" | "isTerminalReady"
  >,
  command: string,
  opts?: { maxWaitMs?: number; pollMs?: number },
): Promise<boolean> {
  const cmd = command.trim();
  if (!cmd) return false;
  bridge.ensureTerminalSession();
  const maxWait = opts?.maxWaitMs ?? 10_000;
  const poll = opts?.pollMs ?? 180;
  const deadline = Date.now() + maxWait;
  while (Date.now() < deadline) {
    if (bridge.runInActiveTerminal(cmd)) return true;
    await new Promise((r) => window.setTimeout(r, poll));
  }
  return false;
}
