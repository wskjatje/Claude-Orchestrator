import { createContext, useContext } from "react";

import type { Ctx } from "@/hooks/use-theme";

export const ThemeContext = createContext<Ctx | null>(null);

export function useTheme() {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error("useTheme must be used within ThemeProvider");
  return ctx;
}
