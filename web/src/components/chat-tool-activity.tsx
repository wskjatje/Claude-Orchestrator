import { useState } from "react";
import { Loader2, RotateCw } from "lucide-react";
import { toast } from "sonner";
import { PLAN_BUILD_BUTTON } from "@/lib/ui-copy";
import {
  runCommandInWorkbenchTerminalBridge,
  workbenchTerminalFocusTab,
} from "@/lib/workbench-terminal-run-bridge";

import {
  type ToolActivityItem,
  toolActivityLabel,
  friendlyToolFailure,
  collapseExploreTools,
} from "@/lib/chat-tool-activity";

async function rerunBashInTerminal(command: string) {
  const cmd = command.trim();
  if (!cmd) {
    toast.message("无命令可重跑");
    return;
  }
  workbenchTerminalFocusTab();
  const ok = await runCommandInWorkbenchTerminalBridge(cmd);
  if (ok) toast.success("已在终端重跑");
  else toast.error("终端未就绪，请先打开底栏终端");
}

/** 单行工具活动（无厚重气泡） */
export function ChatToolActivityRow({
  name,
  tool,
  arg,
  status,
  output,
  onClick,
}: ToolActivityItem & { onClick?: () => void }) {
  const displayArg = arg?.trim().replace(/^[`'"]|[`'"]$/g, "");
  const canRerun = /^(Bash|Ran|run_command|run_tests)$/i.test(name) && Boolean(displayArg);
  // Cursor 文案：失败写成 `Edit failed` / `Run failed`，不再挂状态点/图标
  const baseLabel = toolActivityLabel(tool || name);
  const failVerb: Record<string, string> = {
    Edited: "Edit",
    Created: "Create",
    Moved: "Move",
    Deleted: "Delete",
    Ran: "Run",
    Todo: "Todo update",
  };
  const displayLabel = `${status === "fail" ? (failVerb[baseLabel] ?? baseLabel) : baseLabel}${
    status === "fail" ? " failed" : ""
  }`;
  // 成功工具可点击展开真实返回（查询/读取/落盘证据），不摆展开箭头
  const expandable = status === "ok" && Boolean(output) && !onClick;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const body = (
    <>
      <span className="chat-tool-activity-name">{displayLabel}</span>
      {displayArg ? (
        <span className="chat-tool-activity-arg" title={displayArg}>
          {displayArg}
        </span>
      ) : null}
      <span className="chat-tool-activity-tail">
        {status === "running" ? (
          <Loader2 className="chat-tool-activity-status animate-spin" aria-hidden />
        ) : null}
      </span>
      {canRerun ? (
        <button
          type="button"
          className="chat-tool-activity-rerun inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[10.5px] text-muted-foreground/80 opacity-0 transition-opacity hover:bg-secondary hover:text-foreground group-hover/toolrow:opacity-100 focus-visible:opacity-100"
          title="在集成终端重跑此命令"
          aria-label="在终端重跑"
          onClick={(e) => {
            e.stopPropagation();
            void rerunBashInTerminal(displayArg || "");
          }}
        >
          <RotateCw className="h-3 w-3" aria-hidden />
          Rerun
        </button>
      ) : null}
    </>
  );
  const rowClass = `chat-tool-activity-row${status === "fail" ? " chat-tool-activity-row--fail" : ""}`;
  const row = onClick ? (
    <button
      type="button"
      className={`${rowClass} chat-tool-activity-row--clickable group/toolrow`}
      onClick={onClick}
    >
      {body}
    </button>
  ) : expandable ? (
    <button
      type="button"
      className={`${rowClass} chat-tool-activity-row--clickable group/toolrow`}
      aria-expanded={detailsOpen}
      title="查看工具返回"
      onClick={() => setDetailsOpen((v) => !v)}
    >
      {body}
    </button>
  ) : (
    <div className={`${rowClass} group/toolrow`}>{body}</div>
  );
  if (status === "fail" && output) {
    return (
      <div className="chat-tool-activity-failure">
        {row}
        <div className="chat-tool-activity-error-summary">{friendlyToolFailure(output)}</div>
        <details className="chat-tool-activity-error-details">
          <summary>View error details</summary>
          <pre className="chat-tool-activity-error">{output}</pre>
        </details>
      </div>
    );
  }
  if (!expandable) return row;
  return (
    <div>
      {row}
      {detailsOpen ? <pre className="chat-tool-activity-output">{output}</pre> : null}
    </div>
  );
}

/** 已写入文件 = 轻量 Edit 行（点开进中栏 Review / 文件） */
export function ChatEditedFileRow({
  path,
  added,
  removed,
  created,
  onOpen,
  onBuildFromPlan,
}: {
  path: string;
  added?: number;
  removed?: number;
  created?: boolean;
  onOpen?: () => void;
  onBuildFromPlan?: () => void;
}) {
  const fileName = path.split("/").pop() || path;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      <ChatToolActivityRow
        name={created ? "Created" : "Edited"}
        arg={fileName}
        status="ok"
        onClick={onOpen}
      />
      {added || removed ? (
        <span className="flex shrink-0 items-center gap-1 font-mono text-[11px]">
          {added ? <span className="text-success">+{added}</span> : null}
          {removed ? <span className="text-destructive">−{removed}</span> : null}
        </span>
      ) : null}
      {onBuildFromPlan ? (
        <button
          type="button"
          className="btn-row shrink-0 text-[11px]"
          onClick={(e) => {
            e.stopPropagation();
            onBuildFromPlan();
          }}
        >
          {PLAN_BUILD_BUTTON}
        </button>
      ) : null}
    </div>
  );
}

function formatExploredCaption(kids: ToolActivityItem[]): string {
  const files: string[] = [];
  let searches = 0;
  let lints = 0;
  for (const k of kids) {
    if (/^Diagnostics$/i.test(k.name)) {
      lints += 1;
      continue;
    }
    if (/^(Grep|Search|WebSearch|WebFetch)$/i.test(k.name)) {
      searches += 1;
      continue;
    }
    const raw = (k.arg || "").trim().replace(/^[`'"]|[`'"]$/g, "");
    if (!raw) continue;
    const name = raw.split("/").pop() || raw;
    if (name && !files.includes(name)) files.push(name);
  }
  const parts: string[] = [];
  if (files.length === 1) parts.push(files[0]);
  else if (files.length > 1) parts.push(`${files.length} files`);
  if (searches) parts.push(`${searches} search${searches === 1 ? "" : "es"}`);
  if (lints) parts.push(`${lints} diagnostic${lints === 1 ? "" : "s"}`);
  return parts.join(", ");
}

function ExploredRow({ item }: { item: ToolActivityItem }) {
  const [open, setOpen] = useState(false);
  const kids = item.children || [];
  const failures = kids.filter((tool) => tool.status === "fail");
  const caption = [
    formatExploredCaption(kids) || item.arg || "",
    failures.length ? `${failures.length} failed` : "",
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <div className="chat-tool-activity-explored">
      <button
        type="button"
        className="chat-tool-activity-explored-btn chat-tool-activity-explored-btn--caption"
        aria-expanded={open}
        title="查看读取与搜索结果"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="chat-tool-activity-explored-label">Explored</span>
        {caption ? (
          <span className="chat-tool-activity-explored-caption" title={caption}>
            {caption}
          </span>
        ) : null}
      </button>
      {open && kids.length ? (
        <div className="chat-tool-activity-explored-body">
          {kids.map((ex, j) => (
            <ChatToolActivityRow key={`ex:${ex.name}:${ex.arg ?? ""}:${j}`} {...ex} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** 连续工具调用（默认密度） */
export function ChatToolActivityGroup({ items }: { items: ToolActivityItem[] }) {
  if (!items.length) return null;
  const collapsed = collapseExploreTools(items);

  return (
    <div className="chat-tool-activity-group">
      {collapsed.map((item, i) =>
        item.name === "Explored" && item.children?.length ? (
          <ExploredRow key={`explored:${i}`} item={item} />
        ) : (
          <ChatToolActivityRow key={`${item.name}:${item.arg ?? ""}:${i}`} {...item} />
        ),
      )}
    </div>
  );
}
