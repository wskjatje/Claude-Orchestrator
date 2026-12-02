import { useEffect, useState } from "react";

export function useDockCollapsibleState(
  lineCount: number,
  collapseAfterLines = 8,
  defaultExpanded = false,
  /** 变更时重置展开态（如 enrich 后行数变化、换文件） */
  resetKey?: string | number,
) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const collapsible = lineCount > collapseAfterLines;
  useEffect(() => {
    setExpanded(defaultExpanded);
  }, [resetKey, defaultExpanded, collapseAfterLines]);
  return {
    expanded,
    setExpanded,
    collapsible,
    toggle: () => {
      if (!collapsible) return;
      setExpanded((v) => !v);
    },
  };
}
