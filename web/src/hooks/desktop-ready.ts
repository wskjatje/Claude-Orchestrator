import { createContext, useContext } from "react";
import { hasDesktopRuntime } from "@/lib/desktop-api";
import { DESKTOP_HYDRATING, LOCAL_ONLY_HINT, MSG_API_NOT_READY } from "@/lib/ui-copy";

import type { DesktopGatePhase } from "@/hooks/use-desktop-ready";

export const DesktopReadyContext = createContext(false);

export function useDesktopReady(): boolean {
  return useContext(DesktopReadyContext);
}

/** 渲染/UI 门控：hydration 完成且 window.desktop 可用 */
export function useHasDesktop(): boolean {
  const ready = useDesktopReady();
  return ready && hasDesktopRuntime();
}

export function useDesktopGate(): {
  phase: DesktopGatePhase;
  desktopReady: boolean;
  hasDesktop: boolean;
} {
  const desktopReady = useDesktopReady();
  const hasDesktop = useHasDesktop();
  if (!desktopReady) {
    return { phase: "hydrating", desktopReady: false, hasDesktop: false };
  }
  if (!hasDesktop) {
    return { phase: "offline", desktopReady: true, hasDesktop: false };
  }
  return { phase: "ready", desktopReady: true, hasDesktop: true };
}

/** 主操作门控：phase 为 ready 且所需 API 存在时可点 */
export function useDesktopActionGate(apiReady: boolean): {
  phase: DesktopGatePhase;
  desktopReady: boolean;
  hasDesktop: boolean;
  canAct: boolean;
  blockHint: string;
} {
  const gate = useDesktopGate();
  const canAct = gate.phase === "ready" && apiReady;
  let blockHint = "";
  if (!canAct) {
    if (gate.phase === "hydrating") blockHint = DESKTOP_HYDRATING;
    else if (gate.phase === "offline") blockHint = LOCAL_ONLY_HINT;
    else if (!apiReady) blockHint = MSG_API_NOT_READY;
  }
  return { ...gate, canAct, blockHint };
}
