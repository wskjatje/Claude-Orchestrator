import type { DesktopApi } from "@/types/desktop";
import { applyUnifiedDiff } from "@/lib/apply-unified-diff";

/** 卡片 / 侧栏共用：把 fence 正文或 unified diff 解析成最终落盘内容 */
export async function resolveWorkspaceEditContent(opts: {
  path: string;
  /** fence 全文；diff 时可为 diffBody 占位 */
  content: string;
  source?: "fence" | "cli" | "summary" | "diff";
  diffBody?: string;
  readFile?: (
    relPath: string,
  ) => Promise<{ ok?: boolean; text?: string | null } | null | undefined>;
}): Promise<{ ok: true; text: string; previous: string } | { ok: false; error: string }> {
  const { path, content, source, diffBody, readFile } = opts;
  let previous = "";
  if (readFile) {
    try {
      const prev = await readFile(path);
      if (prev?.ok && typeof prev.text === "string") previous = prev.text;
    } catch {
      previous = "";
    }
  }

  if (source === "diff" || (diffBody != null && diffBody.length > 0 && content === diffBody)) {
    const body = diffBody || content;
    const applied = applyUnifiedDiff(previous, body);
    if (applied == null) {
      return { ok: false, error: "无法应用此 diff（与磁盘基线不匹配）" };
    }
    return { ok: true, text: applied, previous };
  }

  return { ok: true, text: content, previous };
}

/** Resolve every change against a single workspace before submitting one disk transaction. */
export async function applyWorkspaceEdits(
  api: Pick<DesktopApi, "workspaceApplyWriteFence" | "readWorkspaceTextFile">,
  workspaceRoot: string,
  edits: Omit<Parameters<typeof resolveWorkspaceEditContent>[0], "readFile">[],
) {
  if (!api.readWorkspaceTextFile || !edits.length) {
    return { ok: false as const, error: "没有可应用的工作区改动" };
  }
  const changes = [];
  const seen = new Set<string>();
  for (const edit of edits) {
    const path = edit.path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!path || seen.has(path)) {
      return {
        ok: false as const,
        error: `「${path || "未知路径"}」有重复或无效的改动，请逐项处理。`,
      };
    }
    seen.add(path);
    const before = await api.readWorkspaceTextFile(path, workspaceRoot);
    if ((!before.ok && !before.missing) || (before.ok && (!before.version || before.truncated))) {
      return { ok: false as const, error: before.error || `无法读取「${path}」的完整基线。` };
    }
    const resolved = await resolveWorkspaceEditContent({
      ...edit,
      path,
      readFile: async () => before,
    });
    if (!resolved.ok) return resolved;
    changes.push({
      path,
      content: resolved.text,
      expectedFingerprint: before.version,
      expectMissing: before.missing === true,
    });
  }
  const result = await api.workspaceApplyWriteFence(changes, workspaceRoot);
  if (!result.ok) return { ok: false as const, error: result.error || "写入失败" };
  return { ok: true as const, patches: result.patches ?? [] };
}
