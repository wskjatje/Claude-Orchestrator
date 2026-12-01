/**
 * 聊天 → 工作台内嵌浏览器：与 React 树位置无关（ChatPage 在 WorkspaceProvider 外也能调用）。
 * Cursor 行为：对话里的本机地址在工作台内打开，而不是甩到系统浏览器。
 */

const OPEN_EVENT = "workbench-browser:open-url";

const LOCAL_URL_RE =
  /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d{1,5})?(?:[/?#]|$)/i;

let listenerCount = 0;

/** 是否为本机地址（预览/开发服务器） */
export function isLocalPreviewUrl(url: string): boolean {
  return LOCAL_URL_RE.test(String(url || "").trim());
}

/** 工作台内嵌浏览器是否就绪（没有监听者时调用方应回退到系统浏览器） */
export function hasWorkbenchBrowserListener(): boolean {
  return listenerCount > 0;
}

/** 请求在工作台内嵌浏览器打开；返回 false 表示没有监听者（非工作台页面）。 */
export function openWorkbenchBrowserUrl(url: string): boolean {
  const target = String(url || "").trim();
  if (!target || typeof window === "undefined" || listenerCount === 0) return false;
  window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: { url: target } }));
  return true;
}

/** 由工作台 WorkbenchWorkspaceProvider 订阅 */
export function onWorkbenchBrowserOpen(fn: (url: string) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ url?: string }>).detail;
    const url = typeof detail?.url === "string" ? detail.url.trim() : "";
    if (url) fn(url);
  };
  window.addEventListener(OPEN_EVENT, handler);
  listenerCount += 1;
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    listenerCount = Math.max(0, listenerCount - 1);
    window.removeEventListener(OPEN_EVENT, handler);
  };
}
