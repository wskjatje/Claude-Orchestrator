import { resolveSetiIcon } from "@/lib/seti/resolve-seti-icon";

/** @deprecated 保留导出供调试；图标已切换为 Seti */
export function explorerIconifyId(
  ext?: string,
  fileName?: string,
  isDir?: boolean,
  theme: "light" | "dark" = "light",
): string | null {
  if (isDir) return null;
  const icon = resolveSetiIcon(fileName, { ext, theme });
  return icon.id;
}
