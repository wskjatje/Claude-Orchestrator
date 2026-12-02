import { useLayoutEffect, useState, type ReactNode } from "react";
import { installDesktopBridge } from "@/lib/install-desktop-bridge";
import { markDesktopHydrated } from "@/lib/desktop-api";

import { DesktopReadyContext } from "@/hooks/desktop-ready";

/** SSR / hydration 完成后再注入 window.desktop，避免与 SSR HTML 不一致 */
export function DesktopHydrationProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);

  // useLayoutEffect：hydration 后、浏览器绘制前注入，缩短「控件灰掉」窗口（仍晚于 SSR 首帧）
  useLayoutEffect(() => {
    if (typeof window === "undefined") return;
    installDesktopBridge();
    markDesktopHydrated();
    setReady(true);
  }, []);

  return <DesktopReadyContext.Provider value={ready}>{children}</DesktopReadyContext.Provider>;
}

/** hydration → 离线 → 就绪；禁止用离线文案冒充「还在注入桥接」 */
export type DesktopGatePhase = "hydrating" | "offline" | "ready";
