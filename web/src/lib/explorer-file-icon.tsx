import { cn } from "@/lib/utils";
import { SetiFileIcon } from "@/lib/seti/seti-file-icon";

/**
 * 对齐 Cursor：目录仅 twistie、无文件夹图标；文件用 Seti，尺寸跟文字行齐。
 */
export function ExplorerTreeIcon({
  ext,
  fileName,
  isDir,
  className,
}: {
  ext?: string;
  fileName?: string;
  isDir?: boolean;
  /** 保留 API；目录不再渲染图标 */
  expanded?: boolean;
  className?: string;
}) {
  if (isDir) return null;

  return (
    <span className="explorer-tree-icon-wrap inline-flex shrink-0 items-center justify-center">
      <SetiFileIcon ext={ext} fileName={fileName} className={cn("explorer-tree-icon", className)} />
    </span>
  );
}
