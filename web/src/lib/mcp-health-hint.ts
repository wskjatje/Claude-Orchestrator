import { toast } from "sonner";
import type { DesktopApi } from "@/types/desktop";

/** 从快照统计 ok/total（与 use-mcp-health-summary 一致） */
export function summarizeMcpHealthSnapshot(
  snapshot:
    | {
        servers?: Record<string, { status?: string }>;
      }
    | null
    | undefined,
): { okCount: number; total: number } {
  const servers = snapshot?.servers;
  if (!servers || typeof servers !== "object") return { okCount: 0, total: 0 };
  const entries = Object.values(servers);
  const total = entries.length;
  const okCount = entries.filter((s) => String(s?.status || "").toLowerCase() === "ok").length;
  return { okCount, total };
}

/** 提示已配置服务器的健康快照，实际任务的 MCP 依赖由 Host 检查。 */
export async function toastMcpHealthIfDegraded(api: DesktopApi | null | undefined): Promise<void> {
  if (!api?.mcpGetHealthSnapshot) return;
  try {
    const r = await api.mcpGetHealthSnapshot();
    if (!r?.ok) return;
    const { okCount, total } = summarizeMcpHealthSnapshot(r.snapshot);
    if (r.missing || total === 0) return;
    if (okCount === 0) return;
    if (okCount < total) {
      toast.message(`MCP 快照 ${okCount}/${total} 部分不可用（详见通讯页）。`);
    }
  } catch {
    /* ignore */
  }
}
