import type { DesktopApi } from "@/types/desktop";
import {
  extractPreviewHint,
  formatPreviewAssistantReply,
  isPythonPreviewQuestion,
  performProjectPreview,
} from "@/lib/project-preview";
import {
  runCommandInWorkbenchTerminalBridge,
  workbenchTerminalFocusTab,
  workbenchTerminalInterrupt,
} from "@/lib/workbench-terminal-run-bridge";
import { getBusyPortHits, getForwardedPorts } from "@/lib/workbench-ports-registry";
import { isRunProjectRequest } from "@/lib/run-intent";

export type ProjectRunPlan = {
  ok: boolean;
  kind?: string;
  error?: string;
  label?: string;
  command?: string;
  terminalCommand?: string;
  script?: string;
  entryRel?: string;
  cwdRel?: string;
  /** allocatePort 时由服务端分配的可用端口与其地址 */
  port?: number;
  url?: string;
  scanSummary?: string[];
  ctx?: {
    name?: string;
    description?: string;
    framework?: string;
    frameworkVersion?: string;
    scripts?: Record<string, string>;
    deps?: Record<string, string>;
    pythonVersion?: string;
    venv?: string;
  };
};

export type RunProjectResult = {
  ok: boolean;
  displayText: string;
  url?: string | null;
  ranInTerminal?: boolean;
  /** false：不要自动在内嵌浏览器打开（如 /docs 的 Swagger CDN 不可达，页面必然空白） */
  autoOpen?: boolean;
};

/** 「去启动」还是「只看看」：与聊天入口共用同一套意图判断。 */
function isRunProjectIntent(text: string): boolean {
  return isRunProjectRequest(text);
}

/** 检测失败时的详细说明 */
function formatTerminalRunFailedReply(plan: ProjectRunPlan): string {
  const lines: string[] = [];
  lines.push("## 无法自动运行");
  lines.push("");
  lines.push("未能自动检测到项目的启动方式。");
  lines.push("");

  // 服务端返回的扫描摘要优先
  if (plan.scanSummary && plan.scanSummary.length > 0) {
    lines.push("**已扫描**：");
    for (const s of plan.scanSummary) lines.push(`- ${s}`);
    lines.push("");
  } else {
    lines.push("**已扫描**：");
    lines.push("- `package.json`：未找到 dev/start/preview/serve 脚本");
    lines.push("- Python 入口：未找到 app.py / main.py / manage.py");
    lines.push("- HTML 文件：未找到可预览的静态页面");
    lines.push("");
  }

  lines.push("请在底部终端手动执行项目的启动命令。");

  return lines.join("\n");
}

/** 统一的项目运行回复状态：就绪 / 启动中 / 已监听但无页面 / 失败 */
type RunReplyStatus = "ready" | "starting" | "listening" | "failed";

type RunReplyInput = {
  plan: ProjectRunPlan;
  status: RunReplyStatus;
  /** 就绪时可打开的入口（必须是探测过、真能打开的地址） */
  url?: string | null;
  port?: number | null;
  /** 启动命令；终端执行 / 后台托管都会展示 */
  command?: string | null;
  /** 命令在哪执行（默认：底部集成终端） */
  commandIntro?: string;
  /** 状态说明；不传则按 status 给默认文案 */
  note?: string;
  error?: string;
  /** 折叠区详情（依赖、Python 版本等） */
  details?: string[];
  endpoints?: Array<{ method: string; path: string; summary?: string }>;
  openapiUrl?: string;
  /** /docs 的 Swagger CDN 不可达，已跳过自动打开 */
  docsSkipped?: boolean;
  /** 地址是 Bridge 生成的本地接口视图 */
  localViewer?: boolean;
  stopHint?: string;
};

/** 三种运行路径共用的项目类型行，避免同一次「运行项目」出现不同措辞 */
function runProjectTypeLine(plan: ProjectRunPlan): string {
  const ctx = plan.ctx;
  const name = ctx?.name ? `，应用名称：**${ctx.name}**` : "";
  if (plan.kind === "static") return "已检测到项目类型：**静态 HTML 项目**";
  if (plan.kind === "python") {
    const fw = ctx?.framework || "Python";
    const ver = ctx?.frameworkVersion ? ` ${ctx.frameworkVersion}` : "";
    return `已检测到项目类型：**${fw}${ver} 项目**${name}`;
  }
  if (plan.kind === "npm-script") {
    const fw = ctx?.framework
      ? ` / ${ctx.framework}${ctx.frameworkVersion ? ` ${ctx.frameworkVersion}` : ""}`
      : "";
    return `已检测到项目类型：**Node.js${fw} 项目**${name}`;
  }
  return `已检测到项目类型：**${ctx?.framework || plan.kind || "项目"}**${name}`;
}

function defaultRunNote(input: RunReplyInput): string {
  switch (input.status) {
    case "ready":
      return input.localViewer
        ? "服务已就绪。该服务只提供 HTTP 接口（没有前端页面），已用本地接口视图打开；页面顶部可切换原生 Swagger UI。"
        : "服务已就绪，正在工作台内嵌浏览器中打开。";
    case "starting":
      return "就绪后会自动在工作台内嵌浏览器打开；在此之前访问该端口会返回 404（API 服务通常没有根页面）。";
    case "listening":
      return "纯 API 服务通常没有根页面；接口与响应请看底部终端输出，或确认服务是否提供 /docs、/openapi.json。";
    default:
      return "";
  }
}

/**
 * 「运行项目」唯一回复模板（终端执行 / 服务端托管预览 / 静态页共用）：
 * 类型 → 入口 → 命令 → 地址或状态 → 停止方式。
 * 规则：只有真正就绪才给「访问地址」；未就绪只给状态，避免把 root 的 404 当入口。
 */
function formatRunReply(input: RunReplyInput): string {
  const { plan, status } = input;
  const lines: string[] = [];
  lines.push("## 项目运行", "");
  lines.push(runProjectTypeLine(plan), "");

  const hasPathInfo = Boolean(plan.entryRel) || Boolean(plan.cwdRel && plan.cwdRel !== ".");
  if (plan.entryRel) lines.push(`> **入口文件**：${plan.entryRel}`);
  if (plan.cwdRel && plan.cwdRel !== ".") lines.push(`> **子目录**：${plan.cwdRel}/`);
  if (hasPathInfo) lines.push("");

  if (input.details && input.details.length > 0) {
    lines.push("<details>", "<summary>查看详情</summary>", "", ...input.details, "</details>", "");
  }

  if (input.command) {
    lines.push(
      input.commandIntro || "已在底部集成终端执行启动命令，进程与输出都在终端里：",
      "",
      "```bash",
      input.command,
      "```",
      "",
    );
  }

  if (status === "failed") {
    lines.push(`服务启动失败：${input.error || "服务未能启动"}`, "");
    lines.push("请检查终端输出，或手动执行项目的启动命令。");
    return lines.join("\n");
  }

  if (status === "ready" && input.url) {
    lines.push(`> **访问地址**：[${input.url}](${input.url})`, "");
  } else if (status === "starting") {
    lines.push(
      input.port
        ? `> **状态**：服务正在启动（端口 ${input.port}），尚未响应 HTTP`
        : "> **状态**：服务正在启动，尚未识别到监听端口",
      "",
    );
  } else if (status === "listening") {
    lines.push(
      input.port
        ? `> **状态**：服务已在监听（端口 ${input.port}），但没有可打开的页面入口`
        : "> **状态**：服务已在监听，但没有可打开的页面入口",
      "",
    );
  } else {
    lines.push("> **状态**：服务已启动，但没有可打开的页面入口", "");
  }

  const note = input.note ?? defaultRunNote(input);
  if (note) lines.push(note, "");

  if (input.docsSkipped) {
    if (input.openapiUrl)
      lines.push(`原始接口定义：[${input.openapiUrl}](${input.openapiUrl})`, "");
    if (input.endpoints && input.endpoints.length > 0) {
      const shown = input.endpoints.slice(0, 30);
      lines.push(`已从 \`/openapi.json\` 读取到 ${input.endpoints.length} 个接口：`, "");
      for (const ep of shown) {
        lines.push(`- \`${ep.method} ${ep.path}\`${ep.summary ? ` — ${ep.summary}` : ""}`);
      }
      if (input.endpoints.length > shown.length) {
        lines.push(`- …… 其余 ${input.endpoints.length - shown.length} 个见 openapi.json`);
      }
      lines.push("");
    }
  }

  lines.push(`停止服务：${input.stopHint || "在终端中按 `Ctrl+C`。"}`);
  return lines.join("\n");
}

/** 静态 HTML 项目运行结果 */
function formatStaticRunReply(
  plan: ProjectRunPlan,
  preview: { ok: boolean; displayText: string; url?: string | null },
): string {
  if (!preview.ok) {
    return formatRunReply({ plan, status: "failed", error: preview.displayText });
  }
  return formatRunReply({
    plan,
    status: "ready",
    url: preview.url ?? null,
    note: preview.url
      ? "已启动静态预览服务，正在工作台内嵌浏览器中打开。"
      : "静态预览服务已启动，但未返回可访问地址。",
    stopHint: "发送「停止预览」可关闭本地预览服务。",
  });
}

/** Python / npm-script 项目运行结果（服务端托管预览） */
function formatPreviewRunReply(
  plan: ProjectRunPlan,
  preview: {
    ok: boolean;
    error?: string;
    url?: string | null;
    kind?: string | null;
    label?: string | null;
    command?: string | null;
    stderr?: string;
    /** 服务已响应 HTTP，但没有可打开的页面（纯接口服务） */
    listening?: boolean;
    /** 服务真实监听的根地址（仅用于说明，不会作为可打开地址） */
    baseUrl?: string | null;
    /** 启动命令因端口占用退出，复用了该端口上已在运行的实例 */
    reusedPort?: number | null;
    plan?: Record<string, unknown>;
  },
): string {
  const ctx = plan.ctx;
  const detailLines: string[] = [];
  if (ctx?.framework) {
    detailLines.push(
      `**框架**：${ctx.framework}${ctx.frameworkVersion ? ` ${ctx.frameworkVersion}` : ""}`,
    );
  }
  if (ctx?.pythonVersion) detailLines.push(`**Python**：${ctx.pythonVersion}`);
  if (ctx?.venv) detailLines.push(`**虚拟环境**：${ctx.venv}/（已检测到）`);
  if (ctx?.deps && Object.keys(ctx.deps).length > 0) {
    detailLines.push("");
    for (const [dep, ver] of Object.entries(ctx.deps).slice(0, 24)) {
      detailLines.push(`${dep.padEnd(20)}${ver ? ver.replace(/^[~^>=<]+/, "") : ""}`);
    }
  }

  if (!preview.ok) {
    return formatRunReply({
      plan,
      status: "failed",
      error: preview.error || preview.stderr || "服务未能启动",
      details: detailLines,
    });
  }

  const command = typeof preview.command === "string" ? preview.command : null;
  // 只有拿到真实页面地址才算 ready；服务在跑但只有接口时如实报 listening。
  const status: RunReplyStatus = preview.url
    ? "ready"
    : preview.listening
      ? "listening"
      : "starting";
  return formatRunReply({
    plan,
    status,
    url: preview.url ?? null,
    command,
    commandIntro: command ? "工作台已在后台执行启动命令，进程与日志由预览服务托管：" : undefined,
    note: preview.url
      ? preview.reusedPort
        ? `端口 ${preview.reusedPort} 上已有服务在运行（通常是同一项目上一次启动的实例），本次启动命令因端口被占用退出，已直接打开该地址。`
        : "服务已在后台启动，可在工作台内嵌浏览器中打开。"
      : status === "listening" && preview.baseUrl
        ? `服务已在后台启动并监听 ${preview.baseUrl}，但只提供 HTTP 接口（没有网页可打开）。`
        : "服务已在后台启动。",
    details: detailLines,
    stopHint: "发送「停止预览」可关闭本地预览服务。",
  });
}

/** 等终端输出里出现监听端口的最长时间 */
const TERMINAL_PORT_WAIT_MS = 30_000;
/** 已有候选端口时，仍先等终端自述端口（uvicorn 等启动后会立刻打印） */
const TERMINAL_PORT_HINT_WAIT_MS = 8_000;
/** 重新运行前，等上一次服务真正退出的最长时间（Ctrl+C 之后） */
const PREVIEW_STOP_WAIT_MS = 6_000;

/**
 * 上一次「运行项目」在集成终端里启动的服务。
 * 再次运行必须能定位到它：先 Ctrl+C 停掉，或确认停不掉后复用同一地址，
 * 否则新命令会写进前台进程的 stdin（不执行），对话却报了一个新端口 → 地址与终端不一致。
 */
type TerminalRunRecord = {
  /** 同一项目的检测结果指纹 */
  key: string;
  /** 终端实际监听的根地址（探测/停止都用它，不带 /docs 等路径） */
  base: string;
  /** 就绪后探测到的可打开入口 */
  landingUrl: string | null;
};

let lastTerminalRun: TerminalRunRecord | null = null;

function terminalRunKey(plan: ProjectRunPlan): string {
  return [
    plan.kind || "",
    plan.cwdRel || ".",
    plan.entryRel || plan.script || "",
    plan.ctx?.name || "",
  ].join("|");
}

/** 单次探测本机地址；返回 null 表示当前 Bridge 不支持探测（旧版本）。 */
async function probeLandingOnce(
  api: DesktopApi,
  base: string,
): Promise<{ url: string; status: number } | null> {
  const probe = api.workspacePickLandingUrl;
  if (!probe || !base) return null;
  try {
    const res = await probe({ url: base });
    if (res?.ok && res.url) {
      const status = Number(res.status || 0);
      return { url: res.url, status };
    }
  } catch {
    /* Bridge 暂不可达按未就绪处理 */
  }
  return { url: base, status: 0 };
}

function isHttpReady(status: number): boolean {
  return status >= 200 && status < 400;
}

/** Ctrl+C 后轮询到端口不再响应（或返回 null 表示无法验证，视为已停止）。 */
async function waitUntilPreviewStopped(
  api: DesktopApi,
  base: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = await probeLandingOnce(api, base);
    if (!alive) return true;
    if (!isHttpReady(alive.status)) return true;
    await sleep(250);
  }
  return false;
}

function formatReuseReply(plan: ProjectRunPlan, url: string): string {
  return formatRunReply({
    plan,
    status: "ready",
    url,
    note: "上一次启动的服务仍在运行，已复用该地址（没有重复启动第二个进程）。如需重启：在终端中按 `Ctrl+C` 停止后再次发送「运行项目」。",
  });
}

/** 端口已被已有实例占用，且该端口本身是可打开页面：直接复用该实例。 */
function formatOccupiedPortReuseReply(
  plan: ProjectRunPlan,
  command: string,
  landing: LandingProbe,
  port: number,
): string {
  return formatRunReply({
    plan,
    status: "ready",
    url: landing.url,
    port,
    command,
    note: `端口 ${port} 上已有服务在运行（通常是同一项目上一次启动的实例），本次启动命令因端口被占用直接退出，已直接打开该地址。要重新启动，请先在终端结束占用 ${port} 的进程。`,
    localViewer: landing.localViewer,
    stopHint: `先结束占用端口 ${port} 的进程，再重新发送「运行项目」。`,
  });
}

/** 端口被占用，但占用者没有可打开的页面：不打开、不猜测。 */
function formatOccupiedPortFailureReply(
  plan: ProjectRunPlan,
  command: string,
  port: number,
): string {
  return formatRunReply({
    plan,
    status: "failed",
    command,
    error: `端口 ${port} 已被占用，且该端口没有可打开的页面（可能是其他程序）。请先结束占用 ${port} 的进程，或在项目里改用其他端口。`,
  });
}
/** 拿到端口后等待服务真正可访问的最长时间 */
const TERMINAL_READY_WAIT_MS = 20_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 与 Cursor 一致：把启动命令放进底部集成终端执行，进程与输出都留在终端里。 */
function planToTerminalCommand(plan: ProjectRunPlan): string {
  const explicit = plan.terminalCommand?.trim();
  if (explicit) return explicit;
  if (plan.kind === "npm-script" && plan.script) {
    const base = plan.command?.trim() || `npm run ${plan.script}`;
    return plan.cwdRel && plan.cwdRel !== "." ? `cd "${plan.cwdRel}" && ${base}` : base;
  }
  const base = plan.command?.trim();
  if (base) {
    return plan.cwdRel && plan.cwdRel !== "." ? `cd "${plan.cwdRel}" && ${base}` : base;
  }
  return "";
}

function extractPortFromCommand(command: string): number | null {
  const match =
    command.match(/--port\s+(\d{2,5})\b/) ||
    command.match(/(?:^|\s)(?:port|PORT)\s*[=:]\s*(\d{2,5})\b/) ||
    command.match(/:(\d{4,5})\b/);
  const port = match ? Number(match[1]) : 0;
  return port >= 1 && port <= 65535 ? port : null;
}

function terminalPreviewPorts(): number[] {
  return getForwardedPorts()
    .filter((entry) => entry.source === "终端")
    .map((entry) => entry.port);
}

/**
 * 终端打印出监听地址 → 端口登记表出现新条目（npm/vite 这类命令里没有端口的项目靠它）。
 * 以「发送命令前」的端口快照为基准，避免把历史输出里的旧端口当成新服务。
 *
 * 同时盯住「端口已被占用」提示：项目已经在本机跑着时，启动命令会直接退出，
 * 这时要拿框架报的端口去探测，是页面就复用，不是页面就如实报错。
 */
async function waitForTerminalPortOrBusy(
  known: Set<number>,
  busyFrom: number,
  timeoutMs: number,
): Promise<{ port: number | null; busyPort: number | null }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const fresh = terminalPreviewPorts().filter((port) => !known.has(port));
    if (fresh.length > 0) return { port: fresh[0], busyPort: null };
    const busy = getBusyPortHits()
      .slice(busyFrom)
      .map((hit) => hit.port)
      .filter((port) => !known.has(port));
    if (busy.length > 0) return { port: null, busyPort: busy[busy.length - 1] };
    await sleep(300);
  }
  return { port: null, busyPort: null };
}

/** 旧版 Bridge 没有探测接口时，按框架猜一个可打开的入口（FastAPI 根路径常 404）。 */
function guessLandingUrl(base: string, plan: ProjectRunPlan): string {
  const framework = String(plan.ctx?.framework || "").toLowerCase();
  if (framework.includes("fastapi")) return `${base}/docs`;
  return base;
}

type LandingProbe = {
  url: string;
  status: number;
  docsAssetsOk?: boolean;
  /** Bridge 用本地 OpenAPI 视图替代了会空白的 /docs */
  localViewer?: boolean;
  /** 服务已响应 HTTP（含 404），但没有可打开的页面入口 */
  listening?: boolean;
};

async function waitForPreviewLanding(
  api: DesktopApi,
  base: string,
  plan: ProjectRunPlan,
  timeoutMs: number,
): Promise<LandingProbe> {
  const probe = api.workspacePickLandingUrl;
  let last: LandingProbe | null = null;
  if (probe) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await probe({ url: base });
        if (res?.ok && res.url) {
          last = {
            url: res.url,
            status: Number(res.status || 0),
            docsAssetsOk: res.docsAssetsOk,
            localViewer: res.localViewer,
            listening: res.listening,
          };
          if (last.status >= 200 && last.status < 400) return last;
        }
      } catch {
        /* Bridge 暂不可达，继续等 */
      }
      await sleep(700);
    }
  }
  if (last && last.status > 0) return last;
  return { url: guessLandingUrl(base, plan), status: 0 };
}

/** /docs、/redoc 这类页面是否依赖 cdn.jsdelivr.net（不可达时会一直空白） */
function isDocsLandingUrl(url: string): boolean {
  return /\/docs\/?$|\/redoc\/?$/i.test(String(url || "").trim());
}

function formatTerminalExecutionReply(
  plan: ProjectRunPlan,
  command: string,
  result: {
    url: string | null;
    ready: boolean;
    port: number | null;
    /** 仅 /docs、/redoc：Swagger CDN 是否可达 */
    docsAssetsOk?: boolean;
    /** 地址是 Bridge 生成的本地接口视图（CDN 不可达时的替代） */
    localViewer?: boolean;
    /** 服务已响应 HTTP，只是没有页面入口 */
    listening?: boolean;
    /** CDN 不可达时，从 openapi.json 读到的接口清单 */
    endpoints?: Array<{ method: string; path: string; summary?: string }>;
    openapiUrl?: string;
  },
): string {
  const docsOffline = result.ready && result.docsAssetsOk === false;
  const status: RunReplyStatus = result.ready
    ? "ready"
    : result.listening
      ? "listening"
      : "starting";
  return formatRunReply({
    plan,
    status,
    url: result.url,
    port: result.port,
    command,
    commandIntro: "已在底部集成终端执行启动命令，进程与输出都在终端里：",
    docsSkipped: docsOffline,
    endpoints: result.endpoints,
    openapiUrl: result.openapiUrl,
    localViewer: result.localViewer,
    note: docsOffline
      ? "服务已就绪。但接口文档页的 Swagger 资源来自 `cdn.jsdelivr.net`，当前网络不可达，浏览器只会显示空白，已跳过自动打开。"
      : undefined,
  });
}

/**
 *「运行项目」：检测 → 在集成终端执行 → 识别端口/地址 → 状态摘要。
 * 终端不可用时回退到服务端托管预览；静态 HTML 仍走本地静态服务。
 */
export async function runProjectFromChat(
  api: DesktopApi,
  userLine: string,
  opts?: { openTerminal?: () => void },
): Promise<RunProjectResult> {
  // 任何环节（RPC 失败、Bridge 返回空、预览启动异常）都收敛成可展示的结果，
  // 不让「运行项目」因为抛错而在对话里整段消失。
  try {
    return await runProjectFromChatInner(api, userLine, opts);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      displayText: `## 运行项目失败\n\n${msg || "未知错误"}\n\n可在底部终端手动执行启动命令，或发送「停止预览」后重试。`,
    };
  }
}

async function runProjectFromChatInner(
  api: DesktopApi,
  userLine: string,
  opts?: { openTerminal?: () => void },
): Promise<RunProjectResult> {
  const runProject = isRunProjectIntent(userLine);
  const hint = extractPreviewHint(userLine);
  const preferPython = isPythonPreviewQuestion(userLine);

  // 服务端检测
  if (!api.workspaceDetectRunPlan) {
    return { ok: false, displayText: "当前环境不支持自动检测项目启动方式，请在底部终端手动运行。" };
  }

  const plan = (await api.workspaceDetectRunPlan({
    hint: runProject ? userLine.trim() : hint,
    userLine: userLine.trim(),
    preferStatic: !runProject,
    preferPython,
    // 运行项目要在终端里执行：让 Bridge 把命令里的端口换成当前空闲端口
    allocatePort: runProject,
  })) as ProjectRunPlan;

  if (!plan || typeof plan !== "object") {
    throw new Error("Bridge 未返回项目检测结果，请确认服务端已启动后重试。");
  }

  if (!plan.ok) {
    return { ok: false, displayText: formatTerminalRunFailedReply(plan) };
  }

  // "运行项目" — 优先在底部集成终端执行（Cursor 风格：命令、进程、输出都可见）
  if (runProject) {
    // 静态 HTML → 本地静态服务
    if (plan.kind === "static" && plan.entryRel) {
      const preview = await performProjectPreview(api, userLine, {
        preferStatic: true,
        preferPython: false,
        entryRel: plan.entryRel,
      });
      return { ok: preview.ok, url: preview.url, displayText: formatStaticRunReply(plan, preview) };
    }

    const terminalCommand = planToTerminalCommand(plan);
    if ((plan.kind === "python" || plan.kind === "npm-script") && terminalCommand) {
      opts?.openTerminal?.();
      // 先切到终端 Tab，保证用户能立刻看到命令与输出
      workbenchTerminalFocusTab();

      // 重复运行：上一次的服务如果还占着终端前台，直接写命令只会进它的 stdin 不执行。
      // 先 Ctrl+C 停掉；停不掉就复用原地址，绝不再起第二个端口。
      const runKey = terminalRunKey(plan);
      if (lastTerminalRun && lastTerminalRun.key === runKey) {
        const alive = await probeLandingOnce(api, lastTerminalRun.base);
        if (alive && isHttpReady(alive.status)) {
          workbenchTerminalInterrupt();
          const stopped = await waitUntilPreviewStopped(
            api,
            lastTerminalRun.base,
            PREVIEW_STOP_WAIT_MS,
          );
          if (!stopped) {
            const reuseUrl = lastTerminalRun.landingUrl || alive.url;
            return {
              ok: true,
              url: reuseUrl,
              ranInTerminal: true,
              displayText: formatReuseReply(plan, reuseUrl),
            };
          }
        } else if (!alive) {
          // 旧 Bridge 无法探测：仍先 Ctrl+C，再给 Shell 一点回到提示符的时间
          workbenchTerminalInterrupt();
          await sleep(800);
        }
        lastTerminalRun = null;
      }

      const portsBefore = new Set(terminalPreviewPorts());
      const busyFrom = getBusyPortHits().length;
      const sent = await runCommandInWorkbenchTerminalBridge(terminalCommand, {
        maxWaitMs: 15_000,
      });
      if (sent) {
        workbenchTerminalFocusTab();
        // 对话里的地址必须与终端真正监听的地址一致：优先采用终端自己打印出来的端口
        // （命令里的 --port 可能被占用或框架忽略，如旧 Bridge 未改写端口）。
        // 终端迟迟没打印监听地址时才退回计划端口/命令端口。
        const plannedPort = plan.port ?? extractPortFromCommand(terminalCommand) ?? null;
        const { port: spokenPort, busyPort } = await waitForTerminalPortOrBusy(
          portsBefore,
          busyFrom,
          plannedPort ? TERMINAL_PORT_HINT_WAIT_MS : TERMINAL_PORT_WAIT_MS,
        );
        // 没有新端口，但框架报告端口被占用：看看占用者是不是同一项目在跑。
        if (!spokenPort && busyPort) {
          const busyBase = `http://127.0.0.1:${busyPort}`;
          const busyLanding = await waitForPreviewLanding(api, busyBase, plan, 5_000);
          if (isHttpReady(busyLanding.status)) {
            lastTerminalRun = { key: runKey, base: busyBase, landingUrl: busyLanding.url };
            return {
              ok: true,
              url: busyLanding.url,
              ranInTerminal: true,
              autoOpen: !(busyLanding.docsAssetsOk === false && isDocsLandingUrl(busyLanding.url)),
              displayText: formatOccupiedPortReuseReply(
                plan,
                terminalCommand,
                busyLanding,
                busyPort,
              ),
            };
          }
          return {
            ok: false,
            ranInTerminal: true,
            displayText: formatOccupiedPortFailureReply(plan, terminalCommand, busyPort),
          };
        }
        const port = spokenPort ?? plannedPort;
        const base = port ? `http://127.0.0.1:${port}` : plan.url || "";
        const landing = base
          ? await waitForPreviewLanding(api, base, plan, TERMINAL_READY_WAIT_MS)
          : { url: "", status: 0 };
        const ready = isHttpReady(landing.status);
        // FastAPI 的 /docs 依赖 cdn.jsdelivr.net：不可达时页面永远空白。
        // 此时不自动打开空白页，改为在对话里列出 openapi.json 的真实接口。
        const docsOffline =
          ready && landing.docsAssetsOk === false && isDocsLandingUrl(landing.url);
        let endpoints: Array<{ method: string; path: string; summary?: string }> = [];
        if (docsOffline && api.workspaceOpenApiSummary) {
          try {
            const summary = await api.workspaceOpenApiSummary({ url: base });
            if (summary?.ok && Array.isArray(summary.endpoints)) endpoints = summary.endpoints;
          } catch {
            /* 摘要失败不影响启动结论 */
          }
        }
        if (port) {
          // 记下终端真正服务的地址，供下一次「运行项目」停服/复用
          lastTerminalRun = {
            key: runKey,
            base: `http://127.0.0.1:${port}`,
            landingUrl: ready ? landing.url : null,
          };
        }
        return {
          ok: true,
          // 未就绪时不暴露地址：避免自动打开 / 点击后被带到 root 的 404 页面
          url: ready ? landing.url : null,
          ranInTerminal: true,
          autoOpen: ready && !docsOffline,
          // 就绪后才给出可打开入口（FastAPI 根路径 404 → /docs → 统一换成本地接口视图）。
          displayText: formatTerminalExecutionReply(plan, terminalCommand, {
            url: ready ? landing.url : null,
            ready,
            port,
            docsAssetsOk: landing.docsAssetsOk,
            localViewer: landing.localViewer,
            listening: landing.listening,
            endpoints,
            openapiUrl: docsOffline && base ? `${base}/openapi.json` : undefined,
          }),
        };
      }
      // 终端不可用（未挂载/未就绪）→ 回退到服务端托管预览
    }

    // Python / npm-script → workspaceStartPreview（服务端 spawn 进程 + 捕获输出）
    if ((plan.kind === "python" || plan.kind === "npm-script") && api.workspaceStartPreview) {
      opts?.openTerminal?.();
      const preview = await api.workspaceStartPreview({
        hint: userLine.trim(),
        preferStatic: false,
        preferPython: plan.kind === "python",
        // 不传 entryRel，否则 startProjectPreview 会把 run.py / .html 当静态文件 serve
      });
      if (!preview || typeof preview !== "object") {
        throw new Error("Bridge 未返回预览启动结果，请确认服务端已启动后重试。");
      }
      return {
        ok: preview.ok,
        url: preview.url ?? null,
        displayText: formatPreviewRunReply(plan, preview),
        ranInTerminal: false,
      };
    }

    return { ok: false, displayText: "当前项目类型暂不支持自动运行，请在底部终端手动执行。" };
  }

  // "预览" 模式 — 不在 run-project 路径下时才走这里
  return runNonProjectPreview(api, plan, userLine);
}

async function runNonProjectPreview(
  api: DesktopApi,
  plan: ProjectRunPlan,
  userLine: string,
): Promise<RunProjectResult> {
  // 静态 HTML → 本地静态服务
  if (plan.kind === "static") {
    const preview = await performProjectPreview(api, userLine, {
      preferStatic: true,
      preferPython: false,
      entryRel: plan.entryRel,
    });
    return { ok: preview.ok, displayText: preview.displayText, url: preview.url };
  }

  // Python / npm-script → 服务端预览（spawn + 捕获输出）
  if ((plan.kind === "python" || plan.kind === "npm-script") && api.workspaceStartPreview) {
    const preview = await api.workspaceStartPreview({
      hint: userLine.trim(),
      preferStatic: false,
      preferPython: plan.kind === "python",
      // 不传 entryRel，否则 startProjectPreview 会把 run.py 当静态文件 serve
    });
    return {
      ok: preview.ok,
      url: preview.url ?? null,
      displayText: formatPreviewRunReply(plan, preview),
    };
  }

  // 兜底：尝试直接打开预览
  const preview = await performProjectPreview(api, userLine);
  return { ok: preview.ok, displayText: preview.displayText, url: preview.url };
}

export { formatPreviewAssistantReply };
