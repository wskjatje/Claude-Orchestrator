import { toastWorkspaceWriteSuccess } from "@/lib/toast-workspace-write";
import {
  setWorkspaceWriteCheckpointScope,
  stashWorkspaceWriteCheckpoint,
} from "@/lib/workspace-write-checkpoint";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { getDesktop } from "@/lib/desktop-api";
import { useDesktopReady } from "@/hooks/desktop-ready";
import type { WorkspacePanelTreeNode } from "@/types/desktop";
import { WORKSPACE_TREE_OFFLINE } from "@/lib/ui-copy";
import {
  fileNameFromRel,
  isBrowserTab,
  isFileTab,
  type WorkbenchBrowserTab,
  type WorkbenchEditorTab,
  type WorkbenchFileTab,
} from "@/types/workbench-editor";
import { sanitizeBrowserNavigationUrl, isBlankBrowserUrl } from "@/lib/workbench-browser-frame";
import { WORKBENCH_BROWSER_OPEN_TAB_MESSAGE } from "@/lib/workbench-browser-messages";
import { onWorkbenchBrowserOpen } from "@/lib/workbench-browser-open";
import { hasEmbeddedBrowserNative } from "@/lib/embedded-browser-native";
import { onBridgeEvent } from "@/lib/install-desktop-bridge";
import { normalizeFileContentForEditor } from "@/lib/format-file-content";
import { isBinaryFileResult } from "@/lib/is-binary-file";
import { buildExplorerGitDecor, parseGitStatusShortBranch } from "@/lib/explorer-git-decor";
import { requestWorkbenchLint } from "@/lib/workbench-lint-bridge";
import { registerWorkbenchOpenFileHandler } from "@/lib/workbench-open-file";
import { setPendingLineGoto } from "@/lib/codemirror-pending-goto";
import { setOpenEditorRelPaths } from "@/lib/active-editor-path";

import { WorkbenchWorkspaceContext } from "@/contexts/use-workbench-workspace";

function shortenHomeInPath(abs: string): string {
  const m = abs.match(/^(\/Users\/[^/]+)(\/.*)?$/);
  if (m) return `~${m[2] ?? ""}`;
  const w = abs.match(/^(\/home\/[^/]+)(\/.*)?$/);
  if (w) return `~${w[2] ?? ""}`;
  return abs;
}

function makeTabId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function revokeBlobUrl(tab: WorkbenchEditorTab) {
  if (isBrowserTab(tab) && tab.blobUrl?.startsWith("blob:")) {
    try {
      URL.revokeObjectURL(tab.blobUrl);
    } catch {
      /* ignore */
    }
  }
}

export type WorkbenchWorkspaceContextValue = {
  rootLabel: string;
  workspaceRoot: string | null;
  tree: WorkspacePanelTreeNode[];
  /** 文件树是否因预算/层级截断（截断时 UI 必须提示，不能让用户误以为已展示完全） */
  treeTruncated: boolean;
  /** git 状态字母（路径 → U/M/A/…） */
  gitStatusByPath: Map<string, string>;
  /** 含 git 变更的文件及其祖先目录（用于蓝色圆点） */
  gitHasDecoration: Set<string>;
  filesErr: string | null;
  loadingFiles: boolean;
  /** Active file tab path — for file tree highlight */
  selectedRelPath: string | null;
  editorTabs: WorkbenchEditorTab[];
  activeEditorTabId: string | null;
  activeEditorTab: WorkbenchEditorTab | null;
  shellText: string;
  shellErr: string | null;
  loadingShell: boolean;
  diffText: string;
  diffErr: string | null;
  statusLine: string;
  loadingDiff: boolean;
  gitCommits: { hash: string; subject: string }[];
  gitLogErr: string | null;
  loadingGitLog: boolean;
  openFile: (
    relPath: string,
    opts?: { line?: number; column?: number; preview?: boolean; pin?: boolean },
  ) => Promise<void>;
  openBrowserTab: (url?: string, opts?: { label?: string; blobUrl?: string | null }) => void;
  navigateBrowserTab: (tabId: string, url: string) => void;
  setActiveEditorTab: (tabId: string) => void;
  closeEditorTab: (tabId: string) => void;
  /** 关闭除指定标签外的全部编辑器标签 */
  closeOtherEditorTabs: (keepTabId: string) => void;
  closePreview: () => void;
  updateFileTabContent: (tabId: string, content: string) => void;
  saveFileTab: (
    tabId: string,
    proposal?: { content: string; expectedDraft: string },
  ) => Promise<boolean>;
  reloadFileTab: (tabId: string) => Promise<void>;
  prepareWorkspaceChange: () => Promise<boolean>;
  refreshFiles: () => Promise<void>;
  refreshShell: () => Promise<void>;
  refreshDiff: () => Promise<void>;
  refreshGitLog: () => Promise<void>;
};

export function WorkbenchWorkspaceProvider({ children }: { children: ReactNode }) {
  const desktopReady = useDesktopReady();
  const [rootLabel, setRootLabel] = useState("（未选择工作区）");
  const [workspaceRoot, setWorkspaceRoot] = useState<string | null>(null);
  useEffect(() => {
    setWorkspaceWriteCheckpointScope(workspaceRoot);
    return () => setWorkspaceWriteCheckpointScope(null);
  }, [workspaceRoot]);
  const filesRequest = useRef(0);
  const savingTabs = useRef(new Set<string>());
  const draftPrompt = useRef<((choice: "save" | "discard" | "cancel") => void) | null>(null);
  const [draftConfirmation, setDraftConfirmation] = useState<{
    names: string[];
    kind: "workspace" | "close" | "reload";
  } | null>(null);
  const askDraftChoice = useCallback((names: string[], kind: "workspace" | "close" | "reload") => {
    if (draftPrompt.current) return Promise.resolve("cancel" as const);
    return new Promise<"save" | "discard" | "cancel">((resolve) => {
      draftPrompt.current = resolve;
      setDraftConfirmation({ names, kind });
    });
  }, []);
  const [tree, setTree] = useState<WorkspacePanelTreeNode[]>([]);
  const [treeTruncated, setTreeTruncated] = useState(false);
  const [gitStatusByPath, setGitStatusByPath] = useState<Map<string, string>>(() => new Map());
  const [gitHasDecoration, setGitHasDecoration] = useState<Set<string>>(() => new Set());
  const [filesErr, setFilesErr] = useState<string | null>(null);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [editorTabs, setEditorTabs] = useState<WorkbenchEditorTab[]>([]);
  const [activeEditorTabId, setActiveEditorTabId] = useState<string | null>(null);
  const editorTabsRef = useRef(editorTabs);
  editorTabsRef.current = editorTabs;
  const [shellText, setShellText] = useState("");
  const [shellErr, setShellErr] = useState<string | null>(null);
  const [loadingShell, setLoadingShell] = useState(false);
  const [diffText, setDiffText] = useState("");
  const [diffErr, setDiffErr] = useState<string | null>(null);
  const [statusLine, setStatusLine] = useState("");
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [gitCommits, setGitCommits] = useState<{ hash: string; subject: string }[]>([]);
  const [gitLogErr, setGitLogErr] = useState<string | null>(null);
  const [loadingGitLog, setLoadingGitLog] = useState(false);

  const visibleTabs = useMemo(
    () => editorTabs.filter((tab) => !isFileTab(tab) || tab.workspaceRoot === workspaceRoot),
    [editorTabs, workspaceRoot],
  );
  const activeEditorTab = useMemo(
    () => visibleTabs.find((t) => t.id === activeEditorTabId) ?? null,
    [visibleTabs, activeEditorTabId],
  );

  const selectedRelPath = useMemo(
    () => (activeEditorTab && isFileTab(activeEditorTab) ? activeEditorTab.relPath : null),
    [activeEditorTab],
  );

  useEffect(() => {
    setOpenEditorRelPaths(visibleTabs.filter(isFileTab).map((t) => t.relPath));
  }, [visibleTabs]);

  const refreshFiles = useCallback(async () => {
    const api = getDesktop();
    if (!api?.listWorkspacePanelTree) {
      setFilesErr(WORKSPACE_TREE_OFFLINE);
      setTree([]);
      setTreeTruncated(false);
      return;
    }
    const request = ++filesRequest.current;
    setLoadingFiles(true);
    setFilesErr(null);
    try {
      const r = await api.listWorkspacePanelTree();
      if (request !== filesRequest.current) return;
      setWorkspaceRoot(r.root?.trim() || null);
      if (!r.ok) {
        setRootLabel(r.root ? shortenHomeInPath(r.root) : "（未选择工作区）");
        setTree([]);
        setTreeTruncated(false);
        setGitStatusByPath(new Map());
        setGitHasDecoration(new Set());
        setFilesErr(r.error || "无法列出文件");
        return;
      }
      const root = r.root?.trim() || "";
      setRootLabel(root ? shortenHomeInPath(root) : "（未选择工作区）");
      setTree(Array.isArray(r.tree) ? r.tree : []);
      setTreeTruncated(r.truncated === true);
      for (const tab of editorTabsRef.current) {
        if (!isFileTab(tab) || tab.workspaceRoot !== root || tab.saving) continue;
        void api
          .readWorkspaceTextFile?.(tab.relPath, root)
          .then((result) => {
            if (
              request !== filesRequest.current ||
              (!result.missing && (!result.ok || !tab.missing))
            )
              return;
            setEditorTabs((prev) =>
              prev.map((item) =>
                isFileTab(item) &&
                item.id === tab.id &&
                item.relPath === tab.relPath &&
                !item.saving
                  ? {
                      ...item,
                      missing: result.missing === true,
                      saveError: result.missing
                        ? "文件已删除或移动，标签中的内容仍保留。"
                        : undefined,
                    }
                  : item,
              ),
            );
          })
          .catch(() => {});
      }

      let gitEntries = Array.isArray(r.gitStatus)
        ? r.gitStatus
        : Array.isArray(r.gitChanged)
          ? r.gitChanged.map((p) => ({ path: p, letter: "M" as const }))
          : [];

      if (!gitEntries.length && api.workspaceGetGitDiff) {
        try {
          const diff = await api.workspaceGetGitDiff();
          if (diff.ok && diff.statusLine) {
            gitEntries = parseGitStatusShortBranch(diff.statusLine);
          }
        } catch {
          /* 忽略 git 回退失败 */
        }
      }

      if (request !== filesRequest.current) return;
      const decor = buildExplorerGitDecor(gitEntries);
      setGitStatusByPath(decor.statusByPath);
      setGitHasDecoration(decor.hasDecoration);
      if (!root) setFilesErr("请先在「工作目录」中选择工作区。");
    } catch (e) {
      if (request !== filesRequest.current) return;
      setFilesErr(e instanceof Error ? e.message : String(e));
      setTree([]);
      setTreeTruncated(false);
      setGitStatusByPath(new Map());
      setGitHasDecoration(new Set());
    } finally {
      if (request === filesRequest.current) setLoadingFiles(false);
    }
  }, []);

  const refreshShell = useCallback(async () => {
    const api = getDesktop();
    if (!api?.workspaceGetShellSnapshot) {
      setShellErr("当前环境不支持 Git 快照。");
      setShellText("");
      return;
    }
    setLoadingShell(true);
    setShellErr(null);
    try {
      const r = await api.workspaceGetShellSnapshot();
      if (!r.ok) {
        setShellText("");
        setShellErr(r.error || "读取失败");
        return;
      }
      setShellText((r.text || "").trim() || "（无输出）");
    } catch (e) {
      setShellErr(e instanceof Error ? e.message : String(e));
      setShellText("");
    } finally {
      setLoadingShell(false);
    }
  }, []);

  const refreshDiff = useCallback(async () => {
    const api = getDesktop();
    if (!api?.workspaceGetGitDiff) {
      setDiffErr("当前环境不支持改动预览。");
      setDiffText("");
      return;
    }
    setLoadingDiff(true);
    setDiffErr(null);
    try {
      const r = await api.workspaceGetGitDiff();
      if (!r.ok) {
        setDiffText("");
        setDiffErr(r.error || "读取失败");
        setStatusLine("");
        return;
      }
      setStatusLine((r.statusLine || "").trim());
      setDiffText((r.diff || "").trim() || "（无未提交改动）");
    } catch (e) {
      setDiffErr(e instanceof Error ? e.message : String(e));
      setDiffText("");
    } finally {
      setLoadingDiff(false);
    }
  }, []);

  const refreshGitLog = useCallback(async () => {
    const api = getDesktop();
    if (!api?.workspaceGetGitCommitLog) {
      setGitLogErr("当前环境不支持提交历史。");
      setGitCommits([]);
      return;
    }
    setLoadingGitLog(true);
    setGitLogErr(null);
    try {
      const r = await api.workspaceGetGitCommitLog(48);
      if (!r.ok) {
        setGitCommits([]);
        setGitLogErr(r.error || "读取失败");
        return;
      }
      setGitCommits(Array.isArray(r.commits) ? r.commits : []);
    } catch (e) {
      setGitLogErr(e instanceof Error ? e.message : String(e));
      setGitCommits([]);
    } finally {
      setLoadingGitLog(false);
    }
  }, []);

  const loadFileTabContent = useCallback(
    async (tabId: string, relPath: string, root: string, discardDraft = false) => {
      const api = getDesktop();
      if (!api?.readWorkspaceTextFile) return;
      try {
        const r = await api.readWorkspaceTextFile(relPath, root);
        setEditorTabs((prev) =>
          prev.map((t) => {
            if (t.id !== tabId || !isFileTab(t) || (t.dirty && !discardDraft) || t.saving) return t;
            if (!r.ok && discardDraft) return t;
            if (!r.ok) {
              return { ...t, loading: false, error: r.error || "读取失败", content: "" };
            }
            const binary = isBinaryFileResult(relPath, r.text, r.binary);
            if (binary) {
              return {
                ...t,
                loading: false,
                error: null,
                content: "",
                savedContent: "",
                dirty: false,
                saving: false,
                truncated: Boolean(r.truncated),
                binary: true,
                size: r.size,
                binaryBase64: r.base64 ?? null,
                previewBytes: r.previewBytes,
              };
            }
            const text = normalizeFileContentForEditor(relPath, r.text ?? "");
            return {
              ...t,
              loading: false,
              error: null,
              content: text,
              savedContent: text,
              version: r.version,
              missing: false,
              saveError: undefined,
              dirty: false,
              saving: false,
              truncated: Boolean(r.truncated),
              binary: false,
              size: r.size,
              binaryBase64: null,
              previewBytes: undefined,
            };
          }),
        );
        if (!r.ok) {
          if (discardDraft) toast.error(r.error || "无法重新加载文件");
          return;
        }
        if (isBinaryFileResult(relPath, r.text, r.binary)) return;
        try {
          requestWorkbenchLint([relPath], "open");
        } catch {
          /* lint 不应阻断文件打开 */
        }
      } catch (e) {
        setEditorTabs((prev) =>
          prev.map((t) => {
            if (t.id !== tabId || !isFileTab(t)) return t;
            return {
              ...t,
              loading: false,
              error: e instanceof Error ? e.message : String(e),
              content: "",
            };
          }),
        );
      }
    },
    [],
  );

  const openFile = useCallback(
    async (
      relPath: string,
      opts?: { line?: number; column?: number; preview?: boolean; pin?: boolean },
    ) => {
      if (opts?.line != null) {
        setPendingLineGoto(relPath, opts.line, opts.column ?? 1);
      }

      const api = getDesktop();
      if (!api?.readWorkspaceTextFile || !workspaceRoot) return;

      // 对话定位 / 显式 pin → 固定标签；资源管理器单击 → 预览标签
      const asPreview = opts?.pin === true || opts?.line != null ? false : opts?.preview === true;

      const existing = editorTabs.find(
        (t): t is WorkbenchFileTab =>
          isFileTab(t) && t.workspaceRoot === workspaceRoot && t.relPath === relPath,
      );
      if (existing) {
        setActiveEditorTabId(existing.id);
        if (existing.preview && (opts?.pin || opts?.line != null || opts?.preview === false)) {
          setEditorTabs((prev) =>
            prev.map((t) => (t.id === existing.id && isFileTab(t) ? { ...t, preview: false } : t)),
          );
        }
        if (!existing.dirty) {
          void loadFileTabContent(existing.id, relPath, workspaceRoot);
        }
        return;
      }

      const tabId = makeTabId("file");
      const label = fileNameFromRel(relPath);
      const newTab: WorkbenchFileTab = {
        id: tabId,
        kind: "file",
        workspaceRoot,
        relPath,
        label,
        content: "",
        savedContent: "",
        dirty: false,
        saving: false,
        loading: true,
        error: null,
        truncated: false,
        binary: false,
        preview: asPreview || undefined,
      };
      setEditorTabs((prev) => {
        let next = prev;
        if (asPreview) {
          // 替换已有预览标签（单击预览互替）
          next = prev.filter((t) => !(isFileTab(t) && t.preview && !t.dirty));
        }
        return [...next, newTab];
      });
      setActiveEditorTabId(tabId);
      await loadFileTabContent(tabId, relPath, workspaceRoot);
    },
    [editorTabs, loadFileTabContent, workspaceRoot],
  );

  useEffect(() => {
    registerWorkbenchOpenFileHandler((relPath) => openFile(relPath));
    return () => registerWorkbenchOpenFileHandler(null);
  }, [openFile]);

  const openBrowserTab = useCallback(
    (url?: string, opts?: { label?: string; blobUrl?: string | null }) => {
      const resolved = opts?.blobUrl ?? sanitizeBrowserNavigationUrl(url ?? "");
      const label =
        opts?.label ||
        (resolved === "about:blank"
          ? "浏览器"
          : (() => {
              try {
                return new URL(resolved).host || "浏览器";
              } catch {
                return "浏览器";
              }
            })());

      // 先算好 id 再同步写 tabs + activeId，避免在 setEditorTabs updater 内嵌套
      // setActiveEditorTabId，导致新标签首帧以 active=false（display:none）挂载 iframe。
      if (!opts?.blobUrl && !isBlankBrowserUrl(resolved)) {
        const existing = editorTabsRef.current.find((t) => isBrowserTab(t) && t.url === resolved);
        if (existing) {
          setActiveEditorTabId(existing.id);
          return;
        }
        const tabId = makeTabId("browser");
        const newTab: WorkbenchBrowserTab = {
          id: tabId,
          kind: "browser",
          url: resolved,
          label,
          blobUrl: null,
        };
        setEditorTabs((prev) => {
          const again = prev.find((t) => isBrowserTab(t) && t.url === resolved);
          if (again) return prev;
          return [...prev, newTab];
        });
        setActiveEditorTabId(tabId);
        return;
      }

      const tabId = makeTabId("browser");
      const newTab: WorkbenchBrowserTab = {
        id: tabId,
        kind: "browser",
        url: resolved,
        label,
        blobUrl: opts?.blobUrl ?? null,
      };
      setEditorTabs((prev) => [...prev, newTab]);
      setActiveEditorTabId(tabId);
    },
    [],
  );

  const navigateBrowserTab = useCallback((tabId: string, url: string) => {
    const resolved = sanitizeBrowserNavigationUrl(url);
    setEditorTabs((prev) =>
      prev.map((t) => {
        if (t.id !== tabId || !isBrowserTab(t)) return t;
        if (t.blobUrl?.startsWith("blob:")) {
          try {
            URL.revokeObjectURL(t.blobUrl);
          } catch {
            /* ignore */
          }
        }
        let label = "浏览器";
        try {
          label = new URL(resolved).host || "浏览器";
        } catch {
          /* keep default */
        }
        return { ...t, url: resolved, label, blobUrl: null };
      }),
    );
  }, []);

  const setActiveEditorTab = useCallback((tabId: string) => {
    setActiveEditorTabId(tabId);
  }, []);

  const closeEditorTab = useCallback(
    async (tabId: string) => {
      const closing = editorTabs.find((t) => t.id === tabId);
      if (closing && isFileTab(closing)) {
        if (savingTabs.current.has(closing.id)) return;
        if (closing.dirty && (await askDraftChoice([closing.label], "close")) !== "discard") return;
      }
      if (closing) revokeBlobUrl(closing);

      setEditorTabs((prev) => {
        const next = prev.filter((t) => t.id !== tabId);
        if (activeEditorTabId === tabId) {
          const idx = prev.findIndex((t) => t.id === tabId);
          const visible = next.filter(
            (tab) => !isFileTab(tab) || tab.workspaceRoot === workspaceRoot,
          );
          const fallback = visible[idx] ?? visible.at(-1) ?? null;
          setActiveEditorTabId(fallback?.id ?? null);
        }
        return next;
      });
    },
    [editorTabs, activeEditorTabId, workspaceRoot, askDraftChoice],
  );

  const closeOtherEditorTabs = useCallback(
    async (keepTabId: string) => {
      const closing = visibleTabs.filter((tab) => tab.id !== keepTabId);
      if (closing.some((tab) => savingTabs.current.has(tab.id))) return;
      const dirty = closing.filter((tab) => isFileTab(tab) && tab.dirty);
      if (
        dirty.length &&
        (await askDraftChoice(
          dirty.map((tab) => tab.label),
          "close",
        )) !== "discard"
      )
        return;
      for (const tab of closing) revokeBlobUrl(tab);
      const ids = new Set(closing.map((tab) => tab.id));
      setEditorTabs((prev) => prev.filter((tab) => !ids.has(tab.id)));
      setActiveEditorTabId(keepTabId);
    },
    [visibleTabs, askDraftChoice],
  );

  const closePreview = useCallback(() => {
    if (activeEditorTabId) closeEditorTab(activeEditorTabId);
  }, [activeEditorTabId, closeEditorTab]);

  const updateFileTabContent = useCallback((tabId: string, content: string) => {
    setEditorTabs((prev) =>
      prev.map((t) => {
        if (t.id !== tabId || !isFileTab(t)) return t;
        const dirty = content !== t.savedContent;
        return {
          ...t,
          content,
          dirty,
          // 编辑后固定预览标签
          preview: dirty ? false : t.preview,
        };
      }),
    );
  }, []);

  const saveFileTab = useCallback(
    async (tabId: string, proposal?: { content: string; expectedDraft: string }) => {
      const tab = editorTabsRef.current.find((t) => t.id === tabId && isFileTab(t));
      if (
        !tab ||
        !isFileTab(tab) ||
        tab.binary ||
        tab.truncated ||
        tab.workspaceRoot !== workspaceRoot ||
        !tab.version ||
        savingTabs.current.has(tabId)
      )
        return false;
      if (proposal && proposal.expectedDraft !== tab.content) {
        toast.error("编辑器内容已变化，请重新生成修改");
        return false;
      }
      const content = proposal?.content ?? tab.content;
      if (content === tab.savedContent) return true;
      const api = getDesktop();
      if (!api?.workspaceApplyWriteFence) {
        toast.error("无法保存文件");
        return false;
      }
      savingTabs.current.add(tabId);
      setEditorTabs((prev) =>
        prev.map((t) => (t.id === tabId && isFileTab(t) ? { ...t, saving: true } : t)),
      );
      try {
        const result = await api.workspaceApplyWriteFence(
          [{ path: tab.relPath, content, expectedFingerprint: tab.version }],
          tab.workspaceRoot,
        );
        const patch = result.patches?.[0];
        const version = patch?.version;
        if (!result.ok || !version) {
          const message = result.missing
            ? "文件已删除，草稿仍保留在标签页。"
            : result.error || "保存失败";
          setEditorTabs((prev) =>
            prev.map((t) =>
              t.id === tabId && isFileTab(t)
                ? { ...t, saveError: message, missing: result.missing }
                : t,
            ),
          );
          toast.error(message);
          return false;
        }
        setEditorTabs((prev) =>
          prev.map((t) =>
            t.id === tabId && isFileTab(t)
              ? {
                  ...t,
                  version,
                  content: t.content === tab.content ? content : t.content,
                  savedContent: content,
                  dirty: t.content !== tab.content && t.content !== content,
                  saveError: undefined,
                }
              : t,
          ),
        );
        if (proposal && patch?.checkpointBefore !== undefined) {
          stashWorkspaceWriteCheckpoint(
            tab.relPath,
            patch.checkpointBefore,
            tab.workspaceRoot,
            patch,
          );
          toastWorkspaceWriteSuccess("", { writtenPaths: [tab.relPath] });
        } else {
          toast.success("文件已保存");
        }
        try {
          requestWorkbenchLint([tab.relPath]);
        } catch {
          /* lint is independent of saving */
        }
        void refreshFiles();
        return true;
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "保存失败");
        return false;
      } finally {
        savingTabs.current.delete(tabId);
        setEditorTabs((prev) =>
          prev.map((t) => (t.id === tabId && isFileTab(t) ? { ...t, saving: false } : t)),
        );
      }
    },
    [refreshFiles, workspaceRoot],
  );

  const reloadFileTab = useCallback(
    async (tabId: string) => {
      const tab = editorTabsRef.current.find((item) => item.id === tabId);
      if (
        !tab ||
        !isFileTab(tab) ||
        tab.workspaceRoot !== workspaceRoot ||
        savingTabs.current.has(tabId)
      )
        return;
      if (tab.dirty && (await askDraftChoice([tab.label], "reload")) !== "discard") return;
      await loadFileTabContent(tabId, tab.relPath, tab.workspaceRoot, true);
    },
    [loadFileTabContent, workspaceRoot, askDraftChoice],
  );

  const finishDraftPrompt = useCallback((choice: "save" | "discard" | "cancel") => {
    const resolve = draftPrompt.current;
    draftPrompt.current = null;
    setDraftConfirmation(null);
    resolve?.(choice);
  }, []);

  const prepareWorkspaceChange = useCallback(async () => {
    if (savingTabs.current.size || draftPrompt.current) {
      toast.error("请等待当前文件操作完成");
      return false;
    }
    const dirty = visibleTabs.filter((tab) => isFileTab(tab) && tab.dirty);
    if (!dirty.length) return true;
    const choice = await askDraftChoice(
      dirty.map((tab) => tab.label),
      "workspace",
    );
    if (choice === "cancel") return false;
    if (choice === "save") {
      for (const tab of dirty) if (!(await saveFileTab(tab.id))) return false;
    } else {
      const ids = new Set(dirty.map((tab) => tab.id));
      setEditorTabs((prev) => prev.filter((tab) => !ids.has(tab.id)));
    }
    return true;
  }, [visibleTabs, saveFileTab, askDraftChoice]);

  const hasDrafts = editorTabs.some((tab) => isFileTab(tab) && tab.dirty);
  useEffect(() => {
    if (!hasDrafts) return;
    const protectDrafts = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", protectDrafts);
    return () => window.removeEventListener("beforeunload", protectDrafts);
  }, [hasDrafts]);

  useEffect(() => {
    if (!desktopReady) return;
    const api = getDesktop();
    if (!api) return;

    const openFromDetail = (detail: unknown) => {
      const url =
        detail && typeof detail === "object" && "url" in detail
          ? String((detail as { url?: string }).url || "")
          : "";
      if (!url || isBlankBrowserUrl(url)) return;
      openBrowserTab(url);
    };

    if (hasEmbeddedBrowserNative()) {
      void api.consumePendingDesktopBrowser?.().then((res) => {
        if (res?.url) openBrowserTab(res.url);
      });
    }

    const offDesktop = api.onDesktopOpenBrowser?.((detail) => openFromDetail(detail));
    const offBridge = onBridgeEvent("desktop:openBrowser", openFromDetail);
    // 聊天里点击本机地址 / 「运行项目」成功 → 在工作台内嵌浏览器打开（Cursor 行为）
    const offLocalOpen = onWorkbenchBrowserOpen((url) => {
      if (!url || isBlankBrowserUrl(url)) return;
      openBrowserTab(sanitizeBrowserNavigationUrl(url));
    });

    return () => {
      offDesktop?.();
      offBridge();
      offLocalOpen();
    };
  }, [desktopReady, openBrowserTab]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: string; logicalUrl?: string } | null;
      if (!data || data.type !== WORKBENCH_BROWSER_OPEN_TAB_MESSAGE) return;
      const source = event.source;
      if (!source) return;
      const fromBrowserFrame = Array.from(
        document.querySelectorAll("iframe[data-workbench-browser-frame]"),
      ).some((el) => el instanceof HTMLIFrameElement && el.contentWindow === source);
      if (!fromBrowserFrame) return;
      const url = typeof data.logicalUrl === "string" ? data.logicalUrl.trim() : "";
      if (!url || isBlankBrowserUrl(url)) return;
      openBrowserTab(sanitizeBrowserNavigationUrl(url));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [openBrowserTab]);

  useEffect(() => {
    if (!desktopReady) return;
    void refreshFiles();
  }, [desktopReady, refreshFiles]);

  useEffect(() => {
    const api = getDesktop();
    if (!api?.onWorkspaceChanged) return;
    const off = api.onWorkspaceChanged((detail) => {
      setWorkspaceRoot(detail.workspace ?? null);
      const rename = detail.rename;
      if (rename) {
        setEditorTabs((prev) =>
          prev.map((tab) => {
            if (
              !isFileTab(tab) ||
              tab.workspaceRoot !== detail.workspace ||
              (tab.relPath !== rename.from && !tab.relPath.startsWith(rename.from + "/"))
            )
              return tab;
            const relPath = rename.to + tab.relPath.slice(rename.from.length);
            return { ...tab, relPath, label: fileNameFromRel(relPath) };
          }),
        );
      }
      void refreshFiles();
    });
    return () => {
      try {
        off?.();
      } catch {
        /* ignore */
      }
    };
  }, [refreshFiles]);

  const value = useMemo(
    () => ({
      rootLabel,
      workspaceRoot,
      tree,
      treeTruncated,
      gitStatusByPath,
      gitHasDecoration,
      filesErr,
      loadingFiles,
      selectedRelPath,
      editorTabs: visibleTabs,
      activeEditorTabId: activeEditorTab?.id ?? null,
      activeEditorTab,
      shellText,
      shellErr,
      loadingShell,
      diffText,
      diffErr,
      statusLine,
      loadingDiff,
      gitCommits,
      gitLogErr,
      loadingGitLog,
      openFile,
      openBrowserTab,
      navigateBrowserTab,
      setActiveEditorTab,
      closeEditorTab,
      closeOtherEditorTabs,
      closePreview,
      updateFileTabContent,
      saveFileTab,
      reloadFileTab,
      prepareWorkspaceChange,
      refreshFiles,
      refreshShell,
      refreshDiff,
      refreshGitLog,
    }),
    [
      rootLabel,
      workspaceRoot,
      tree,
      treeTruncated,
      gitStatusByPath,
      gitHasDecoration,
      filesErr,
      loadingFiles,
      selectedRelPath,
      visibleTabs,
      activeEditorTab,
      shellText,
      shellErr,
      loadingShell,
      diffText,
      diffErr,
      statusLine,
      loadingDiff,
      gitCommits,
      gitLogErr,
      loadingGitLog,
      openFile,
      openBrowserTab,
      navigateBrowserTab,
      setActiveEditorTab,
      closeEditorTab,
      closeOtherEditorTabs,
      closePreview,
      updateFileTabContent,
      saveFileTab,
      reloadFileTab,
      prepareWorkspaceChange,
      refreshFiles,
      refreshShell,
      refreshDiff,
      refreshGitLog,
    ],
  );

  return (
    <WorkbenchWorkspaceContext.Provider value={value}>
      {children}
      <Dialog
        open={Boolean(draftConfirmation)}
        onOpenChange={(open) => {
          if (!open) finishDraftPrompt("cancel");
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>处理未保存的文件</DialogTitle>
            <DialogDescription className="break-all">
              {draftConfirmation?.names.join("、")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => finishDraftPrompt("cancel")}>
              {draftConfirmation?.kind === "workspace" ? "取消切换" : "保留草稿"}
            </Button>
            <Button variant="destructive" onClick={() => finishDraftPrompt("discard")}>
              {draftConfirmation?.kind === "reload" ? "放弃草稿并重新读取" : "放弃修改"}
            </Button>
            {draftConfirmation?.kind === "workspace" ? (
              <Button onClick={() => finishDraftPrompt("save")}>保存后继续</Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </WorkbenchWorkspaceContext.Provider>
  );
}
