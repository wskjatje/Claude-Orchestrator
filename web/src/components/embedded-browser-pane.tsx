import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type RefObject,
} from "react";
import { cn } from "@/lib/utils";
import {
  getEmbeddedBrowserNative,
  isElectronInPaneBrowser,
} from "@/lib/embedded-browser-native";
import { setEmbeddedBrowserLayout } from "@/lib/embedded-browser-session";

type EmbeddedBrowserPaneProps = {
  tabId: string;
  /** 仅用户主动导航时更新；页内链接/表单导航不应触发 React 改 src */
  navigateSrc: string;
  /** iframe 模式：在内容区渲染；native 模式：WebContentsView 布局宿主 */
  iframeMode: boolean;
  iframeRef?: RefObject<HTMLIFrameElement | null>;
  iframeKey?: number;
  /** 是否显示（false 时 native 仅隐藏 view，iframe 仍占位） */
  overlayVisible: boolean;
  /** 页面缩放（native WebContentsView）；1 = 100% */
  zoomFactor?: number;
  onIframeLoad?: () => void;
};

export function EmbeddedBrowserPane({
  tabId,
  navigateSrc,
  iframeMode,
  iframeRef,
  iframeKey = 0,
  overlayVisible,
  zoomFactor = 1,
  onIframeLoad,
}: EmbeddedBrowserPaneProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const layoutFrameRef = useRef<number | null>(null);
  const layoutRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const urlRef = useRef(navigateSrc);
  const overlayVisibleRef = useRef(overlayVisible);
  const zoomRef = useRef(zoomFactor);

  urlRef.current = navigateSrc;
  overlayVisibleRef.current = overlayVisible;
  zoomRef.current = zoomFactor;

  const syncLayout = useCallback(() => {
    if (iframeMode) return;
    if (!hostRef.current) return;
    if (layoutFrameRef.current != null) {
      cancelAnimationFrame(layoutFrameRef.current);
    }
    if (layoutRetryRef.current != null) {
      clearTimeout(layoutRetryRef.current);
      layoutRetryRef.current = null;
    }
    layoutFrameRef.current = requestAnimationFrame(() => {
      layoutFrameRef.current = null;
      const el = hostRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const shouldShow = overlayVisibleRef.current && urlRef.current !== "about:blank";
      if (!shouldShow) {
        void setEmbeddedBrowserLayout(tabId, { visible: false });
        return;
      }
      // 窗口缩放/面板拖拽的中间帧可能是 0 尺寸：此时不要隐藏原生视图，
      // 否则 Chromium 需刷新才恢复；稍后重试一次再决定。
      if (rect.width <= 0.5 || rect.height <= 0.5) {
        layoutRetryRef.current = setTimeout(() => {
          layoutRetryRef.current = null;
          const again = hostRef.current?.getBoundingClientRect();
          if (again && again.width > 0.5 && again.height > 0.5) {
            syncLayout();
          } else {
            void setEmbeddedBrowserLayout(tabId, { visible: false });
          }
        }, 160);
        return;
      }
      void setEmbeddedBrowserLayout(tabId, {
        bounds: {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
        },
        visible: true,
        coordinateSpace: "window",
        zoomFactor: zoomRef.current,
      });
    });
  }, [iframeMode, tabId]);

  useLayoutEffect(() => {
    if (iframeMode) return;
    syncLayout();
    const el = hostRef.current;
    if (!el) return;

    const ro = new ResizeObserver(syncLayout);
    ro.observe(el);
    window.addEventListener("resize", syncLayout);
    window.addEventListener("scroll", syncLayout, true);
    window.visualViewport?.addEventListener("resize", syncLayout);
    // 主进程在窗口 maximize/resize 后主动通知，兜底渲染进程事件丢失
    const offRelayout = getEmbeddedBrowserNative()?.onRelayout?.(() => syncLayout());

    return () => {
      ro.disconnect();
      window.removeEventListener("resize", syncLayout);
      window.removeEventListener("scroll", syncLayout, true);
      window.visualViewport?.removeEventListener("resize", syncLayout);
      offRelayout?.();
      if (layoutFrameRef.current != null) {
        cancelAnimationFrame(layoutFrameRef.current);
      }
      if (layoutRetryRef.current != null) {
        clearTimeout(layoutRetryRef.current);
        layoutRetryRef.current = null;
      }
      void setEmbeddedBrowserLayout(tabId, { visible: false });
    };
  }, [iframeMode, syncLayout, tabId]);

  useEffect(() => {
    if (iframeMode) return;
    syncLayout();
  }, [iframeMode, overlayVisible, zoomFactor, syncLayout]);

  if (iframeMode) {
    const frameSrc = navigateSrc;
    if (frameSrc === "about:blank") return null;
    return (
      <iframe
        key={iframeKey}
        ref={iframeRef}
        data-workbench-browser-frame="1"
        src={frameSrc}
        title="内嵌浏览器"
        allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
        className={cn(
          "embedded-browser-pane absolute inset-0 h-full w-full border-0 bg-background",
        )}
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
        onLoad={onIframeLoad}
      />
    );
  }

  return (
    <div
      ref={hostRef}
      className={cn("embedded-browser-pane pointer-events-none absolute inset-0 min-h-0")}
      aria-hidden={!overlayVisible}
      data-native-pane={isElectronInPaneBrowser() ? "1" : undefined}
    />
  );
}
