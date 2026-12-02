import { createContext, useContext } from "react";

import type { BrowserInspectorContextValue } from "@/contexts/browser-inspector-context";

export const BrowserInspectorContext = createContext<BrowserInspectorContextValue | null>(null);

export function useBrowserInspector() {
  const ctx = useContext(BrowserInspectorContext);
  if (!ctx) {
    throw new Error("useBrowserInspector must be used within BrowserInspectorProvider");
  }
  return ctx;
}

export function useBrowserInspectorOptional() {
  return useContext(BrowserInspectorContext);
}
