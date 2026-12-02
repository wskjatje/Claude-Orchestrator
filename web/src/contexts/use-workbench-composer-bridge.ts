import { createContext, useContext } from "react";

import type { WorkbenchComposerBridgeValue } from "@/contexts/workbench-composer-bridge-context";

export const WorkbenchComposerBridgeContext = createContext<WorkbenchComposerBridgeValue | null>(
  null,
);

export function useWorkbenchComposerBridge() {
  const ctx = useContext(WorkbenchComposerBridgeContext);
  if (!ctx) {
    throw new Error(
      "useWorkbenchComposerBridge must be used within WorkbenchComposerBridgeProvider",
    );
  }
  return ctx;
}

export function useWorkbenchComposerBridgeOptional() {
  return useContext(WorkbenchComposerBridgeContext);
}
