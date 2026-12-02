import { useCallback, useMemo, useRef, type ReactNode } from "react";

import { WorkbenchTerminalBridgeContext } from "@/contexts/use-workbench-terminal-bridge";

type TerminalHandlers = {
  /** 向当前活动终端发送一行命令（需 Shell 已 ready） */
  runInActive: (command: string) => boolean;
  /** 确保至少有一个终端会话 */
  ensureSession: () => void;
  /** 当前活动终端是否可接收命令 */
  isActiveReady: () => boolean;
  /** 切换到底部面板的终端 Tab */
  focusTerminalTab?: () => void;
};

export type WorkbenchTerminalBridgeValue = {
  registerTerminalHandlers: (handlers: TerminalHandlers) => () => void;
  runInActiveTerminal: (command: string) => boolean;
  ensureTerminalSession: () => void;
  isTerminalReady: () => boolean;
  focusTerminalTab: () => void;
};

export function WorkbenchTerminalBridgeProvider({ children }: { children: ReactNode }) {
  const handlersRef = useRef<TerminalHandlers | null>(null);

  const registerTerminalHandlers = useCallback((handlers: TerminalHandlers) => {
    handlersRef.current = handlers;
    return () => {
      if (handlersRef.current === handlers) handlersRef.current = null;
    };
  }, []);

  const runInActiveTerminal = useCallback((command: string) => {
    const cmd = command.trim();
    if (!cmd) return false;
    return handlersRef.current?.runInActive(cmd) ?? false;
  }, []);

  const ensureTerminalSession = useCallback(() => {
    handlersRef.current?.ensureSession();
  }, []);

  const isTerminalReady = useCallback(() => handlersRef.current?.isActiveReady() ?? false, []);

  const focusTerminalTab = useCallback(() => {
    handlersRef.current?.focusTerminalTab?.();
  }, []);

  const value = useMemo(
    () => ({
      registerTerminalHandlers,
      runInActiveTerminal,
      ensureTerminalSession,
      isTerminalReady,
      focusTerminalTab,
    }),
    [
      registerTerminalHandlers,
      runInActiveTerminal,
      ensureTerminalSession,
      isTerminalReady,
      focusTerminalTab,
    ],
  );

  return (
    <WorkbenchTerminalBridgeContext.Provider value={value}>
      {children}
    </WorkbenchTerminalBridgeContext.Provider>
  );
}
