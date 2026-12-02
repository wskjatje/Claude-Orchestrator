import { createContext, useContext } from "react";

import type { WorkbenchWorkspaceContextValue } from "@/contexts/workbench-workspace-context";

export const WorkbenchWorkspaceContext = createContext<WorkbenchWorkspaceContextValue | null>(null);

export function useWorkbenchWorkspace() {
  const ctx = useContext(WorkbenchWorkspaceContext);
  if (!ctx) throw new Error("useWorkbenchWorkspace must be used within WorkbenchWorkspaceProvider");
  return ctx;
}

export function useWorkbenchWorkspaceOptional() {
  return useContext(WorkbenchWorkspaceContext);
}
