import { agentTraceToolLabel, isPlausibleWorkspaceRelPath } from "@/lib/compress-agent-display";

/** 统一时间线标签：Explored / Edited / Ran（对齐 Cursor，不暴露内部工具名） */
export const TOOL_META: Record<string, { label: string }> = {
  Read: { label: "Read" },
  Glob: { label: "Glob" },
  Grep: { label: "Search" },
  Search: { label: "Search" },
  Diagnostics: { label: "Diagnostics" },
  List: { label: "Explored" },
  Todo: { label: "Todo" },
  Move: { label: "Moved" },
  Delete: { label: "Deleted" },
  Explored: { label: "Explored" },
  Edit: { label: "Edited" },
  Write: { label: "Edited" },
  Created: { label: "Created" },
  MultiEdit: { label: "Edited" },
  Edited: { label: "Edited" },
  Bash: { label: "Ran" },
  Ran: { label: "Ran" },
  run_command: { label: "Ran" },
  run_tests: { label: "Ran" },
  WebFetch: { label: "WebFetch" },
  WebSearch: { label: "WebSearch" },
};

/** Read/Search/Grep/Glob/Web* 一律进 Explored */
export const EXPLORE_RE =
  /^(Read|List|Glob|Grep|Search|Diagnostics|WebFetch|WebSearch|Explored|read_file|list_dir|code_search|get_diagnostics)$/i;

export type ToolActivityItem = {
  name: string;
  callId?: string;
  tool?: string;
  arg?: string;
  status?: "running" | "ok" | "fail";
  /** Bash/run_command 输出摘要（进终端卡正文） */
  output?: string;
  children?: ToolActivityItem[];
};

export function toolActivityLabel(name: string) {
  const n = String(name || "").trim();
  const meta = TOOL_META[n] ?? TOOL_META[n.toLowerCase()];
  if (meta) return meta.label;
  if (/^mcp__/i.test(n)) return `MCP · ${n.slice(5).replace(/__/g, " / ")}`;
  // Host 内部工具名（delete_file / todo_write / read_file…）不得直接出现在时间线，
  // 统一收敛到 Cursor 的 Explored / Edited / Ran / Deleted 词汇。
  const canonical = agentTraceToolLabel(n);
  const canonicalMeta = TOOL_META[canonical] ?? TOOL_META[canonical.toLowerCase()];
  if (canonicalMeta) return canonicalMeta.label;
  return n || "Tool";
}

export function friendlyToolFailure(output: string): string {
  const raw = String(output || "").trim();
  if (/atomic write failed:\s*(?:EPERM|EACCES)|operation not permitted/i.test(raw)) {
    return "无法写入目标目录：Bridge 没有操作系统写权限";
  }
  if (/上一次编辑失败后尚未重新读取真实文件/.test(raw)) {
    return "上一次编辑失败，已暂停后续写入并等待重新读取原文件";
  }
  // 优先挑真正的错误行（Cursor 的错误条只显示原因，不回显命令行）
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const hit = lines.find((l) =>
    /(?:^|\b)(?:error|failed|failure|cannot|not found|enoent|eperm|eacces|traceback|exception|fatal)\b/i.test(
      l,
    ),
  );
  const first = hit || lines[0] || "工具执行失败";
  return first.length > 160 ? `${first.slice(0, 157)}…` : first;
}

/**
 * 探索步骤始终折成「Explored N tools」（含仅 1 次）。
 * Edit / Write / Bash / MCP 保持顶层。
 */
export function collapseExploreTools(items: ToolActivityItem[]): ToolActivityItem[] {
  const out: ToolActivityItem[] = [];
  let exploreBuf: ToolActivityItem[] = [];

  const flushExplore = () => {
    if (!exploreBuf.length) return;
    out.push({
      name: "Explored",
      arg: `${exploreBuf.length} tool${exploreBuf.length === 1 ? "" : "s"}`,
      status: exploreBuf.some((item) => item.status === "fail") ? "fail" : "ok",
      children: [...exploreBuf],
    });
    exploreBuf = [];
  };

  for (const item of items) {
    if (EXPLORE_RE.test(item.name) && item.status !== "running") exploreBuf.push(item);
    else {
      flushExplore();
      out.push(item);
    }
  }
  flushExplore();
  return out;
}

export function isFileEditTool(name: string, arg?: string): boolean {
  const pathArg = arg?.trim().replace(/^[`'"]|[`'"]$/g, "") ?? "";
  return Boolean(
    pathArg &&
    /^(Edit|Write|MultiEdit|write_file|search_replace)$/i.test(name) &&
    isPlausibleWorkspaceRelPath(pathArg),
  );
}
