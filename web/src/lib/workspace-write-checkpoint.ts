import type { DesktopApi } from "@/types/desktop";

const MAX = 40;
const MAX_TOTAL_CHARS = 16_000_000;

type MutationEvidence = {
  version?: string;
  previousVersion?: string;
  after?: string;
  isNewFile?: boolean;
};
type Snapshot = MutationEvidence & { before: string };
const stash = new Map<string, Snapshot>();
let totalChars = 0;
let activeWorkspace: string | null = null;

export function setWorkspaceWriteCheckpointScope(workspaceRoot: string | null) {
  activeWorkspace = workspaceRoot;
}

function checkpointKey(file: string, workspaceRoot: string | null) {
  const path = file.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  return workspaceRoot && path ? `${workspaceRoot}\0${path}` : "";
}

function snapshotSize(snapshot: Snapshot) {
  return snapshot.before.length + (snapshot.after?.length ?? 0);
}

function removeSnapshot(key: string) {
  const snapshot = stash.get(key);
  if (!snapshot) return;
  totalChars -= snapshotSize(snapshot);
  stash.delete(key);
}

export function stashWorkspaceWriteCheckpoint(
  path: string,
  previousContent: string,
  workspaceRoot = activeWorkspace,
  evidence?: MutationEvidence,
) {
  const key = checkpointKey(path, workspaceRoot);
  if (!key) return;
  const prior = stash.get(key);
  if (prior && !evidence) return;
  const continuous = Boolean(
    (prior?.version && prior.version === evidence?.previousVersion) ||
    (prior?.after !== undefined && prior?.after === previousContent),
  );
  const snapshot: Snapshot = {
    before: continuous && prior ? prior.before : previousContent,
    version: evidence?.version,
    after: evidence?.version ? undefined : evidence?.after,
    isNewFile: continuous && prior ? prior.isNewFile : evidence?.isNewFile,
  };
  const size = snapshotSize(snapshot);
  if (size > MAX_TOTAL_CHARS) return;
  removeSnapshot(key);
  while (stash.size >= MAX || totalChars + size > MAX_TOTAL_CHARS) {
    const first = stash.keys().next().value;
    if (!first) break;
    removeSnapshot(first);
  }
  stash.set(key, snapshot);
  totalChars += size;
}

export function peekWorkspaceWriteCheckpoint(path: string, workspaceRoot = activeWorkspace) {
  return stash.get(checkpointKey(path, workspaceRoot))?.before;
}

/** Restore only while the file still matches the version produced by the recorded write. */
export async function restoreWorkspaceWriteCheckpoint(
  api: DesktopApi,
  workspaceRoot: string,
  path: string,
  fallback?: Snapshot,
): Promise<{ ok: boolean; error?: string }> {
  const key = checkpointKey(path, workspaceRoot);
  const recorded = stash.get(key);
  const snapshot = recorded?.version || recorded?.after !== undefined ? recorded : fallback;
  if (!snapshot || !api.readWorkspaceTextFile) return { ok: false, error: "缺少可核对的写盘快照" };
  const disk = await api.readWorkspaceTextFile(path, workspaceRoot);
  const matches =
    disk.ok &&
    disk.version &&
    (snapshot.version
      ? disk.version === snapshot.version
      : !disk.truncated && disk.text === snapshot.after);
  if (!matches) return { ok: false, error: "文件已经变更或删除，无法安全撤销" };
  const result = snapshot.isNewFile
    ? await api.mutateExplorerPath?.({
        workspaceRoot,
        operation: "delete",
        relPath: path,
        expectedFingerprint: disk.version,
      })
    : await api.workspaceApplyWriteFence(
        [{ path, content: snapshot.before, expectedFingerprint: disk.version }],
        workspaceRoot,
      );
  if (result?.ok && stash.get(key) === recorded) removeSnapshot(key);
  return result?.ok ? { ok: true } : { ok: false, error: result?.error || "无法撤销写入" };
}
