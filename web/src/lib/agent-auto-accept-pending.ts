import { getDesktop } from "@/lib/desktop-api";
import {
  collapseAcceptedWorkspaceWriteForHistory,
  collapseWorkspaceWriteForHistory,
} from "@/lib/assistant-reply";
import type { AgentFilePatch } from "@/lib/agent-file-patch";
import { mergeAgentFilePatches } from "@/lib/agent-file-patch";
import { dedupeEditsByPath, parseChatFileEdits } from "@/lib/parse-chat-file-edits";
import { stripStreamEventsBlock } from "@/lib/stream-agent-events";
import { applyWorkspaceEdits } from "@/lib/resolve-workspace-edit-content";
import { stashWorkspaceWriteCheckpoint } from "@/lib/workspace-write-checkpoint";
import { clearRejectedWorkspaceWrite } from "@/lib/rejected-workspace-writes";
import { getWorkbenchInteractionMode } from "@/lib/workbench-interaction-mode";

function normPath(p: string): string {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .trim();
}

/**
 * Agent 模式：对本轮助手正文中的 pending 写入自动 Accept（真实写盘）。
 * Ask/Propose 不调用。
 * alreadyWrittenPaths：Host Agent 已直写的路径，只折叠卡片、不再二次写盘。
 */
export async function autoAcceptPendingFromAssistantReply(
  assistantContent: string,
  opts?: {
    alreadyWrittenPaths?: string[];
    workspaceRoot?: string | null;
    /** Host/本地工具已返回的写前/写后 */
    alreadyPatches?: AgentFilePatch[];
  },
): Promise<{
  written: string[];
  nextContent: string;
  failed: string[];
  patches: AgentFilePatch[];
}> {
  if (getWorkbenchInteractionMode() !== "agent") {
    return { written: [], nextContent: assistantContent, failed: [], patches: [] };
  }
  const api = getDesktop();
  if (!api) {
    return { written: [], nextContent: assistantContent, failed: [], patches: [] };
  }

  const already = new Set((opts?.alreadyWrittenPaths || []).map(normPath).filter(Boolean));
  let text = assistantContent;
  const written: string[] = [];
  const failed: string[] = [];
  const patches: AgentFilePatch[] = [];

  for (const p of opts?.alreadyPatches || []) {
    const path = normPath(p.path);
    if (!path) continue;
    const checkpoint = p.checkpointBefore ?? p.before;
    if (checkpoint !== undefined)
      stashWorkspaceWriteCheckpoint(path, checkpoint, opts?.workspaceRoot ?? null);
    patches.push({ ...p, path });
  }

  // 已直写：统一标成已写入，避免「半写半挂」
  for (const p of already) {
    text = collapseAcceptedWorkspaceWriteForHistory(text, p);
    written.push(p);
  }

  const { edits } = parseChatFileEdits(stripStreamEventsBlock(text));
  const pending = dedupeEditsByPath(edits).filter(
    (e) =>
      !e.summaryOnly &&
      !already.has(normPath(e.path)) &&
      (e.writeContent != null || e.diffBody != null) &&
      (e.status === "pending" || e.status == null),
  );
  if (!pending.length) {
    const uniq = [...new Set(written)];
    return {
      written: uniq,
      nextContent: uniq.length ? collapseWorkspaceWriteForHistory(text, uniq) : text,
      failed,
      patches: mergeAgentFilePatches(patches),
    };
  }

  const workspaceRoot = opts?.workspaceRoot;
  const editsToApply = pending.map((edit) => ({
    path: normPath(edit.path),
    content: edit.writeContent ?? edit.diffBody ?? "",
    source: edit.source,
    diffBody: edit.diffBody,
  }));
  const result = workspaceRoot
    ? await applyWorkspaceEdits(api, workspaceRoot, editsToApply).catch(() => null)
    : null;
  if (result?.ok) {
    for (const edit of editsToApply) {
      clearRejectedWorkspaceWrite(edit.path, edit.diffBody || edit.content);
      text = collapseAcceptedWorkspaceWriteForHistory(text, edit.path);
      written.push(edit.path);
    }
    for (const patch of result.patches) {
      if (patch.checkpointBefore !== undefined) {
        stashWorkspaceWriteCheckpoint(patch.path, patch.checkpointBefore, workspaceRoot, patch);
      }
      patches.push(patch);
    }
  } else {
    failed.push(...editsToApply.map((edit) => edit.path));
  }
  const uniq = [...new Set(written)];
  // Host 已写或刚 Accept：折叠整文件代码块，只留路径摘要
  const nextContent = uniq.length ? collapseWorkspaceWriteForHistory(text, uniq) : text;
  return {
    written: uniq,
    nextContent,
    failed: [...new Set(failed)],
    patches: mergeAgentFilePatches(patches),
  };
}
