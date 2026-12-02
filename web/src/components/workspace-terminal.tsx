import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { RefreshCw } from "lucide-react";
import { SetiShellIcon } from "@/lib/seti/seti-file-icon";
import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { cn } from "@/lib/utils";
import { getDesktop } from "@/lib/desktop-api";
import { useDesktopReady, useHasDesktop } from "@/hooks/desktop-ready";
import { useTheme } from "@/hooks/theme";
import { buildXtermTheme } from "@/lib/terminal-theme";
import { DESKTOP_HYDRATING, TERMINAL_OFFLINE } from "@/lib/ui-copy";
import {
  WORKBENCH_MONO_FONT,
  WORKBENCH_TERMINAL_LINE_HEIGHT,
  readWorkbenchTerminalFontSizePx,
} from "@/lib/workbench-fonts";
import {
  connectWorkspaceTerminal,
  type TerminalServerMessage,
} from "@/lib/workspace-terminal-client";
import { appendOutputRaw } from "@/lib/workbench-output-log";
import { scanTextForPorts } from "@/lib/workbench-ports-registry";
import { useWorkbenchComposerBridgeOptional } from "@/contexts/use-workbench-composer-bridge";
import {
  getTerminalSelectionLineRange,
  inferTerminalSourceLabel,
} from "@/lib/terminal-selection-meta";
import { TerminalAddToChatButton } from "@/components/terminal-add-to-chat-button";
import { looksLikeTerminalFailure } from "@/lib/agent-fix-request";

const MIN_TERMINAL_COLS = 24;
const MIN_TERMINAL_ROWS = 2;
const MIN_HOST_WIDTH = 48;
const MIN_HOST_HEIGHT = 16;

function hostReadyForFit(host: HTMLDivElement): boolean {
  return host.clientWidth >= MIN_HOST_WIDTH && host.clientHeight >= MIN_HOST_HEIGHT;
}

function terminalDimensionsReady(term: Terminal, host: HTMLDivElement): boolean {
  return hostReadyForFit(host) && term.cols >= MIN_TERMINAL_COLS && term.rows >= MIN_TERMINAL_ROWS;
}

async function loadXtermModules() {
  const [xtermMod, fitMod] = await Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit"),
  ]);
  await import("@xterm/xterm/css/xterm.css");
  type XTermExport = typeof import("@xterm/xterm");
  type FitExport = typeof import("@xterm/addon-fit");
  const xtermPkg = xtermMod as XTermExport & { default?: XTermExport };
  const fitPkg = fitMod as FitExport & { default?: FitExport };
  const TerminalCtor = xtermPkg.Terminal ?? xtermPkg.default?.Terminal ?? xtermPkg.default;
  const FitAddonCtor = fitPkg.FitAddon ?? fitPkg.default?.FitAddon ?? fitPkg.default;
  if (!TerminalCtor || !FitAddonCtor) {
    throw new Error("无法加载 xterm 模块");
  }
  return {
    Terminal: TerminalCtor as typeof Terminal,
    FitAddon: FitAddonCtor as typeof FitAddon,
  };
}

function shortenHomeInPath(abs: string): string {
  const m = abs.match(/^(\/Users\/[^/]+)(\/.*)?$/);
  if (m) return `~${m[2] ?? ""}`;
  const w = abs.match(/^(\/home\/[^/]+)(\/.*)?$/);
  if (w) return `~${w[2] ?? ""}`;
  return abs;
}

function clearTerminalHost(host: HTMLDivElement) {
  host.replaceChildren();
}

function waitForTerminalFit(
  fit: FitAddon,
  term: Terminal,
  host: HTMLDivElement,
  maxAttempts = 20,
): Promise<void> {
  return new Promise((resolve) => {
    const attempt = (n: number) => {
      if (n >= maxAttempts) {
        resolve();
        return;
      }
      if (host.clientHeight < MIN_HOST_HEIGHT || host.clientWidth < MIN_HOST_WIDTH) {
        requestAnimationFrame(() => attempt(n + 1));
        return;
      }
      try {
        fit.fit();
      } catch {
        requestAnimationFrame(() => attempt(n + 1));
        return;
      }
      const ready = terminalDimensionsReady(term, host);
      if (ready || n >= maxAttempts - 1) resolve();
      else requestAnimationFrame(() => attempt(n + 1));
    };
    requestAnimationFrame(() => attempt(0));
  });
}

function syncTerminalSize(
  fit: FitAddon,
  term: Terminal,
  session: ReturnType<typeof connectWorkspaceTerminal> | null,
  attempt = 0,
) {
  try {
    const host = term.element?.parentElement as HTMLDivElement | null;
    if (!host || !hostReadyForFit(host)) {
      if (attempt < 24) {
        requestAnimationFrame(() => syncTerminalSize(fit, term, session, attempt + 1));
      }
      return;
    }

    const prevRows = term.rows;
    const prevCols = term.cols;
    fit.fit();

    if (!terminalDimensionsReady(term, host)) {
      if (attempt < 24) {
        requestAnimationFrame(() => syncTerminalSize(fit, term, session, attempt + 1));
      }
      return;
    }

    if (term.rows !== prevRows || term.cols !== prevCols) {
      session?.resize(term.cols, term.rows);
    }
    term.scrollToBottom();
  } catch {
    if (attempt < 24) {
      requestAnimationFrame(() => syncTerminalSize(fit, term, session, attempt + 1));
    }
  }
}

export type TerminalPtyMode = "pty" | "python-pty" | "pipe" | null;

export type WorkspaceTerminalMeta = {
  cwdLabel: string;
  cwdFull: string | null;
  shellLabel: string;
  status: "idle" | "connecting" | "ready" | "closed" | "error";
  hint: string | null;
  /** 后端会话模式：pty / python-pty / pipe（pipe 非完整交互） */
  ptyMode: TerminalPtyMode;
};

export type WorkspaceTerminalHandle = {
  restart: () => void;
  kill: () => void;
  /** 关闭页签：销毁 PTY/WebSocket，不写入退出提示 */
  dispose: () => void;
  focus: () => void;
  clear: () => void;
  /** 向 Shell 发送一行命令 */
  runCommand: (command: string) => boolean;
  /** 向当前前台进程发送 Ctrl+C（重新运行项目前停掉上一次的服务） */
  interrupt: () => boolean;
  /**
   * 将 Agent 已执行的命令与输出回显到终端（不重跑，避免双执行）。
   * 对齐 Cursor：底栏可见 Ran 轨迹。
   */
  echoAgentRun: (command: string, output: string, ok: boolean) => boolean;
  isReady: () => boolean;
};

export const WorkspaceTerminal = forwardRef<
  WorkspaceTerminalHandle,
  {
    active: boolean;
    /** 失活时不销毁 PTY（多终端切换） */
    keepAlive?: boolean;
    /** 当前会话是否在面板中可见（keepAlive 时用于隐藏非激活标签） */
    visible?: boolean;
    /** 是否接收键盘焦点（拆分终端时仅聚焦窗格 focus） */
    focused?: boolean;
    /** Shell 路径或别名（bash / zsh / /bin/zsh） */
    shell?: string;
    variant?: "sidebar" | "bottom" | "panel";
    hideChrome?: boolean;
    onMetaChange?: (meta: WorkspaceTerminalMeta) => void;
    renderChrome?: (api: {
      meta: WorkspaceTerminalMeta;
      restart: () => void;
      kill: () => void;
      focus: () => void;
    }) => ReactNode;
  }
>(function WorkspaceTerminal(
  {
    active,
    keepAlive = false,
    visible = true,
    focused = true,
    shell,
    variant = "sidebar",
    hideChrome = false,
    onMetaChange,
    renderChrome,
  },
  ref,
) {
  const shellPathRef = useRef(shell);
  shellPathRef.current = shell;
  const desktopReady = useDesktopReady();
  const hasDesktop = useHasDesktop();
  const composerBridge = useWorkbenchComposerBridgeOptional();
  const { resolved: themeResolved } = useTheme();
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sessionRef = useRef<ReturnType<typeof connectWorkspaceTerminal> | null>(null);
  const terminalWorkspaceRef = useRef<string | null | undefined>(undefined);
  const mountGenRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const disposingRef = useRef(false);
  const resizeDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const selectionDisposableRef = useRef<{ dispose: () => void } | null>(null);
  const [selectionText, setSelectionText] = useState("");
  const [cwdLabel, setCwdLabel] = useState("（加载工作区…）");
  const [cwdFull, setCwdFull] = useState<string | null>(null);
  const [shellLabel, setShellLabel] = useState("zsh");
  const [status, setStatus] = useState<WorkspaceTerminalMeta["status"]>("idle");
  const [hint, setHint] = useState<string | null>(null);
  const [ptyMode, setPtyMode] = useState<TerminalPtyMode>(null);

  const meta: WorkspaceTerminalMeta = { cwdLabel, cwdFull, shellLabel, status, hint, ptyMode };

  useEffect(() => {
    onMetaChange?.({ cwdLabel, cwdFull, shellLabel, status, hint, ptyMode });
  }, [cwdLabel, cwdFull, shellLabel, status, hint, ptyMode, onMetaChange]);

  const teardown = () => {
    resizeObserverRef.current?.disconnect();
    resizeObserverRef.current = null;
    if (resizeDebounceRef.current) {
      clearTimeout(resizeDebounceRef.current);
      resizeDebounceRef.current = null;
    }
    selectionDisposableRef.current?.dispose();
    selectionDisposableRef.current = null;
    setSelectionText("");
    sessionRef.current?.close();
    sessionRef.current = null;
    termRef.current?.dispose();
    termRef.current = null;
    fitRef.current = null;
    if (containerRef.current) clearTerminalHost(containerRef.current);
  };

  const schedulePtyResize = useCallback((cols: number, rows: number) => {
    if (cols < MIN_TERMINAL_COLS || rows < MIN_TERMINAL_ROWS) return;
    if (resizeDebounceRef.current) clearTimeout(resizeDebounceRef.current);
    resizeDebounceRef.current = setTimeout(() => {
      resizeDebounceRef.current = null;
      sessionRef.current?.resize(cols, rows);
    }, 120);
  }, []);

  const applyTheme = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = buildXtermTheme(themeResolved);
    if (term.rows > 0) term.refresh(0, term.rows - 1);
  }, [themeResolved]);

  const mountTerminal = async (
    mountGen: number,
    opts?: { clearScreen?: boolean; workspaceRoot?: string },
  ) => {
    if (!active || !hasDesktop || !containerRef.current) return;
    if (mountGen !== mountGenRef.current) return;

    if (termRef.current && sessionRef.current && keepAlive && !opts?.clearScreen) {
      applyTheme();
      const term = termRef.current;
      const fit = fitRef.current;
      const host = containerRef.current;
      if (term && fit && host) {
        void waitForTerminalFit(fit, term, host).then(() => {
          if (mountGen !== mountGenRef.current) return;
          syncTerminalSize(fit, term, sessionRef.current);
          if (visible && focused) term.focus();
        });
      }
      return;
    }

    teardown();
    if (mountGen !== mountGenRef.current) return;

    disposingRef.current = false;
    setStatus("connecting");
    setHint(null);

    let cwd: string | undefined;
    try {
      const api = getDesktop();
      const ws = opts?.workspaceRoot ?? (api ? await api.getWorkspace() : null);
      if (mountGen !== mountGenRef.current) return;
      terminalWorkspaceRef.current = ws?.trim() || null;
      if (ws) {
        cwd = ws;
        setCwdFull(ws);
        setCwdLabel(shortenHomeInPath(ws));
      } else {
        setCwdFull(null);
        setCwdLabel("（未选择工作区，使用默认目录）");
      }
    } catch {
      if (mountGen !== mountGenRef.current) return;
      setCwdFull(null);
      setCwdLabel("（无法读取工作区）");
    }

    const { Terminal: TerminalCtor, FitAddon: FitAddonCtor } = await loadXtermModules();
    if (mountGen !== mountGenRef.current || !containerRef.current) return;

    const host = containerRef.current;
    clearTerminalHost(host);

    const term = new TerminalCtor({
      cursorBlink: true,
      cursorStyle: "block",
      cursorWidth: 1,
      fontSize: readWorkbenchTerminalFontSizePx(),
      lineHeight: WORKBENCH_TERMINAL_LINE_HEIGHT,
      fontFamily: WORKBENCH_MONO_FONT,
      letterSpacing: 0,
      theme: buildXtermTheme(themeResolved),
      scrollback: 10000,
      allowTransparency: false,
      macOptionIsMeta: true,
      rightClickSelectsWord: true,
      fastScrollModifier: "alt",
    });
    const fit = new FitAddonCtor();
    term.loadAddon(fit);
    term.open(host);
    if (opts?.clearScreen) term.clear();

    await waitForTerminalFit(fit, term, host);
    if (mountGen !== mountGenRef.current) {
      term.dispose();
      return;
    }

    termRef.current = term;
    fitRef.current = fit;

    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      const key = event.key.toLowerCase();
      const mod = event.metaKey || event.ctrlKey;
      if (mod && key === "c" && term.hasSelection()) return false;
      if (mod && key === "v") return false;
      return true;
    });

    const onMsg = (msg: TerminalServerMessage) => {
      if (mountGen !== mountGenRef.current) return;
      if (msg.type === "terminal:output") {
        term.write(msg.data);
        term.scrollToBottom();
        // ESC is the literal prefix of the ANSI CSI sequences emitted by a PTY.
        // eslint-disable-next-line no-control-regex
        const plain = msg.data.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
        if (plain.trim()) {
          appendOutputRaw("terminal", plain);
          scanTextForPorts(plain, "终端");
        }
      } else if (msg.type === "terminal:started") {
        setStatus("ready");
        const modeRaw = String(msg.mode || "").trim();
        const mode: TerminalPtyMode =
          modeRaw === "pty" || modeRaw === "python-pty" || modeRaw === "pipe" ? modeRaw : null;
        setPtyMode(mode);
        if (msg.cwd) {
          setCwdFull(msg.cwd);
          setCwdLabel(shortenHomeInPath(msg.cwd));
        }
        if (msg.shell) {
          const base = msg.shell.split("/").pop() || msg.shell;
          setShellLabel(base);
        }
        if (msg.warning) {
          setHint(msg.warning);
          void import("sonner").then(({ toast }) => {
            toast.message(String(msg.warning), { duration: 8000 });
          });
        } else if (mode === "pipe") {
          const pipeHint =
            "终端为管道模式（非完整 PTY）：交互式程序可能异常；请安装/修复 node-pty。";
          setHint(pipeHint);
          void import("sonner").then(({ toast }) => {
            toast.message(pipeHint, { duration: 8000 });
          });
        } else {
          setHint(null);
        }
        term.scrollToBottom();
      } else if (msg.type === "terminal:error") {
        setStatus("error");
        setHint(msg.error || "终端启动失败");
        term.writeln(`\r\n\x1b[31m[terminal] ${msg.error || "error"}\x1b[0m`);
      } else if (msg.type === "terminal:exit") {
        if (disposingRef.current || mountGen !== mountGenRef.current) return;
        setStatus("connecting");
        session.restart();
      }
    };

    const cols = term.cols;
    const rows = term.rows;
    const session = connectWorkspaceTerminal({
      cwd,
      shell: shellPathRef.current,
      cols,
      rows,
      onMessage: onMsg,
      onOpen: () => {
        if (mountGen === mountGenRef.current) setStatus("connecting");
      },
      onClose: () => {
        if (mountGen === mountGenRef.current) setStatus("closed");
      },
      onError: (err) => {
        if (mountGen !== mountGenRef.current) return;
        setStatus("error");
        setHint(err);
      },
    });
    sessionRef.current = session;

    term.onData((data) => session.sendInput(data));

    selectionDisposableRef.current?.dispose();
    selectionDisposableRef.current = term.onSelectionChange(() => {
      if (mountGen !== mountGenRef.current) return;
      const sel = term.getSelection()?.trim() ?? "";
      setSelectionText(sel);
    });

    const ro = new ResizeObserver(() => {
      if (mountGen !== mountGenRef.current) return;
      if (!activeRef.current) return;
      try {
        if (!hostReadyForFit(host)) return;
        const prevRows = term.rows;
        const prevCols = term.cols;
        fit.fit();
        if (!terminalDimensionsReady(term, host)) return;
        if (term.rows !== prevRows || term.cols !== prevCols) {
          schedulePtyResize(term.cols, term.rows);
        }
        term.scrollToBottom();
      } catch {
        /* ignore */
      }
    });
    ro.observe(host);
    const parentEl = host.parentElement;
    if (parentEl) ro.observe(parentEl);
    resizeObserverRef.current = ro;
  };

  useEffect(() => {
    if (!active || !visible) {
      if (!keepAlive) {
        mountGenRef.current += 1;
        teardown();
        setStatus("idle");
      }
      return;
    }
    const mountGen =
      keepAlive && termRef.current && sessionRef.current
        ? mountGenRef.current
        : ++mountGenRef.current;
    void mountTerminal(mountGen);
    return () => {
      if (!keepAlive) {
        mountGenRef.current += 1;
        teardown();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remount when tab activates
  }, [active, visible, keepAlive, desktopReady, hasDesktop, shell]);

  useEffect(() => {
    if (!active || !visible || !termRef.current) return;
    const term = termRef.current;
    const fit = fitRef.current;
    const host = containerRef.current;
    if (!fit || !host) return;
    let cancelled = false;
    void waitForTerminalFit(fit, term, host).then(() => {
      if (cancelled) return;
      syncTerminalSize(fit, term, sessionRef.current);
      if (focused) term.focus();
    });
    return () => {
      cancelled = true;
    };
  }, [active, visible, focused]);

  useEffect(() => {
    applyTheme();
  }, [applyTheme, themeResolved]);

  useEffect(
    () => () => {
      mountGenRef.current += 1;
      teardown();
    },
    [],
  );

  const mountTerminalRef = useRef(mountTerminal);
  mountTerminalRef.current = mountTerminal;

  const restart = useCallback((workspaceRoot?: string) => {
    disposingRef.current = false;
    const mountGen = ++mountGenRef.current;
    void mountTerminalRef.current(mountGen, { clearScreen: true, workspaceRoot });
  }, []);

  /**
   * 工作区切换后，已打开的终端仍停在旧项目目录，用户在里面执行命令等于操作错项目。
   * 按 Cursor 习惯：终端跟随工作区，在新项目根目录重启（原前台进程随 PTY 结束）。
   */
  useEffect(() => {
    const api = getDesktop();
    if (!api?.onWorkspaceChanged) return;
    const off = api.onWorkspaceChanged((detail) => {
      const next = detail.workspace?.trim() || null;
      if (terminalWorkspaceRef.current === next) return;
      if (!activeRef.current && !sessionRef.current) return;
      terminalWorkspaceRef.current = next;
      if (!next || !activeRef.current || !visibleRef.current) {
        mountGenRef.current += 1;
        teardown();
        setCwdFull(null);
        setCwdLabel(next ? shortenHomeInPath(next) : "（未选择工作区）");
        setStatus("idle");
        return;
      }
      restart(next);
      void import("sonner").then(({ toast }) => {
        toast.message("工作区已切换，终端已在新项目根目录重启");
      });
    });
    return off;
  }, [restart]);

  const kill = useCallback(() => {
    sessionRef.current?.kill();
  }, []);

  const dispose = useCallback(() => {
    disposingRef.current = true;
    mountGenRef.current += 1;
    teardown();
    setStatus("idle");
  }, []);

  const focus = useCallback(() => {
    try {
      const term = termRef.current;
      const fit = fitRef.current;
      if (term && fit) syncTerminalSize(fit, term, sessionRef.current);
      term?.focus();
    } catch {
      /* ignore */
    }
  }, []);

  const clear = useCallback(() => {
    termRef.current?.clear();
  }, []);

  const runCommand = useCallback(
    (command: string) => {
      const line = command.trim();
      if (!line || status !== "ready" || !sessionRef.current) return false;
      sessionRef.current.sendInput(`${line}\r`);
      termRef.current?.scrollToBottom();
      termRef.current?.focus();
      return true;
    },
    [status],
  );

  const interrupt = useCallback(() => {
    if (status !== "ready" || !sessionRef.current) return false;
    // 前台有 uvicorn/npm dev 时，直接写命令只会进入进程 stdin 而不执行；先 Ctrl+C 回到 Shell。
    sessionRef.current.sendInput("\u0003");
    termRef.current?.focus();
    return true;
  }, [status]);

  const echoAgentRun = useCallback(
    (command: string, output: string, ok: boolean) => {
      const term = termRef.current;
      if (!term || status !== "ready") return false;
      const cmd = String(command || "").trim();
      if (!cmd) return false;
      const body = String(output || "")
        .replace(/\r?\n/g, "\r\n")
        .slice(0, 12_000);
      const statusColor = ok ? "32" : "31";
      const statusLabel = ok ? "ok" : "fail";
      term.writeln("");
      term.writeln(`\x1b[90m── Agent · Bash (${statusLabel}) ──\x1b[0m`);
      term.writeln(`\x1b[1m$ ${cmd}\x1b[0m`);
      if (body.trim()) {
        for (const line of body.split(/\r?\n/)) {
          term.writeln(line);
        }
      } else {
        term.writeln("\x1b[90m（无输出）\x1b[0m");
      }
      term.writeln(`\x1b[${statusColor}mexit ${ok ? 0 : 1}\x1b[0m`);
      term.scrollToBottom();
      return true;
    },
    [status],
  );

  const isReady = useCallback(() => status === "ready" && Boolean(sessionRef.current), [status]);

  useImperativeHandle(
    ref,
    () => ({ restart, kill, dispose, focus, clear, runCommand, interrupt, echoAgentRun, isReady }),
    [restart, kill, dispose, focus, clear, runCommand, interrupt, echoAgentRun, isReady],
  );

  const addSelectionToChat = useCallback(() => {
    const term = termRef.current;
    const text = term?.getSelection()?.trim() ?? selectionText.trim();
    if (!text || !composerBridge) return;
    const lineRange = term ? getTerminalSelectionLineRange(term) : undefined;
    composerBridge.addTerminalSelectionToChat({
      text,
      sourceLabel: inferTerminalSourceLabel(shellLabel, text),
      startLine: lineRange?.startLine,
      endLine: lineRange?.endLine,
    });
    term?.clearSelection();
    setSelectionText("");
  }, [composerBridge, selectionText, shellLabel]);

  /** 失败输出 → Agent 修：仅 fail 模式匹配时自动发送（禁纯预填占位） */
  const fixWithAgent = useCallback(() => {
    const term = termRef.current;
    const text = term?.getSelection()?.trim() ?? selectionText.trim();
    if (!text) return;
    void import("@/lib/agent-fix-request").then(({ requestAgentFix }) => {
      requestAgentFix(text);
    });
    term?.clearSelection();
    setSelectionText("");
  }, [selectionText]);

  useEffect(() => {
    if (!active || !composerBridge) return;
    const onKey = (ev: KeyboardEvent) => {
      if (!(ev.metaKey || ev.ctrlKey) || ev.key.toLowerCase() !== "l") return;
      const term = termRef.current;
      if (!term?.hasSelection()) return;
      const sel = term.getSelection()?.trim();
      if (!sel) return;
      ev.preventDefault();
      addSelectionToChat();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, composerBridge, addSelectionToChat]);

  if (!desktopReady) {
    return (
      <div className="p-4 text-[12px] text-muted-foreground" role="status" aria-live="polite">
        {DESKTOP_HYDRATING}
      </div>
    );
  }
  if (!hasDesktop) {
    return <div className="p-4 text-[12px] text-muted-foreground">{TERMINAL_OFFLINE}</div>;
  }

  const isPanel = variant === "panel";
  const showInlineChrome = isPanel && renderChrome && !hideChrome;

  return (
    <div className="flex h-full w-full min-h-0 flex-col">
      {showInlineChrome ? renderChrome({ meta, restart, kill, focus }) : null}
      {variant === "sidebar" ? (
        <>
          <div className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1.5">
            <SetiShellIcon className="h-3.5 w-3.5 text-[16px] leading-none" />
            <span
              className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground"
              title={cwdLabel}
            >
              {cwdLabel}
            </span>
            <span
              className={cn(
                "text-[11px]",
                status === "ready"
                  ? "text-emerald-600 dark:text-emerald-400"
                  : "text-muted-foreground",
              )}
            >
              {status === "ready"
                ? "已连接"
                : status === "connecting"
                  ? "连接中…"
                  : status === "error"
                    ? "错误"
                    : "未连接"}
            </span>
            <button
              type="button"
              onClick={() => restart()}
              className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
              title="重启终端"
              aria-label="重启终端"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
          </div>
          {hint ? (
            <div className="shrink-0 border-b border-border px-2 py-1 text-[11px] text-amber-700 dark:text-amber-300">
              {hint}
            </div>
          ) : null}
        </>
      ) : null}
      {variant === "bottom" && hint ? (
        <div className="shrink-0 border-b border-border px-2 py-1 text-[11px] text-amber-700 dark:text-amber-300">
          {hint}
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1">
        {active && selectionText && (composerBridge || looksLikeTerminalFailure(selectionText)) ? (
          <div className="pointer-events-none absolute right-2 top-2 z-20 flex flex-col items-end gap-1">
            {composerBridge ? (
              <TerminalAddToChatButton
                onClick={addSelectionToChat}
                className="pointer-events-auto !static"
              />
            ) : null}
            {looksLikeTerminalFailure(selectionText) ? (
              <button
                type="button"
                className="pointer-events-auto rounded-md border border-border/80 bg-popover/95 px-2 py-1 text-[11px] font-medium text-foreground shadow-md backdrop-blur-sm hover:bg-secondary"
                onClick={fixWithAgent}
              >
                用 Agent 修
              </button>
            ) : null}
          </div>
        ) : null}
        <div
          ref={containerRef}
          className={cn(
            "workbench-xterm workbench-xterm--panel min-h-0 h-full w-full overflow-hidden",
            isPanel ? "bg-[var(--terminal-bg)]" : "bg-code-bg p-2",
            !visible && "hidden",
          )}
          onClick={focus}
        />
      </div>
    </div>
  );
});
