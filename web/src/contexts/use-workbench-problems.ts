import { createContext, useContext } from "react";

import type { Ctx } from "@/contexts/workbench-problems-context";

export const WorkbenchProblemsContext = createContext<Ctx | null>(null);

export function useWorkbenchProblems() {
  const ctx = useContext(WorkbenchProblemsContext);
  if (!ctx) throw new Error("useWorkbenchProblems must be used within WorkbenchProblemsProvider");
  return ctx;
}

export function useWorkbenchProblemsOptional() {
  return useContext(WorkbenchProblemsContext);
}
