import type { DesktopApi } from "@/types/desktop";
import { openExternalUrl } from "@/lib/open-external";
import { openWorkbenchBrowserUrl } from "@/lib/workbench-browser-open";
import {
  PROJECT_PREVIEW_API_MISSING,
  PROJECT_PREVIEW_STOP_UNSUPPORTED,
  PROJECT_PREVIEW_UNSUPPORTED,
} from "@/lib/ui-copy";
import { isRunProjectRequest } from "@/lib/run-intent";

export type DiskMsg = { role: string; content: string; ts?: number; requestError?: boolean };

/** 用户要求预览/运行项目（不调模型，由 Bridge 检测并启动） */
export function isProjectPreviewMessage(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 160) return false;
  if (isRunProjectRequest(t)) return true;
  if (/^(?:\/preview|\/run(?:-project)?)\b/i.test(t)) return true;
  return (
    /(?:预览|查看|看看|打开|怎么|如何).*(?:页面|效果|界面|login|登录|注册|项目|py|python|后端|api|接口)/i.test(
      t,
    ) ||
    /(?:py|python|\.py|后端|api).*(?:预览|效果|运行|查看)/i.test(t) ||
    /(?:运行|启动|run|start|preview).*(?:项目|应用|dev|开发服务器|本地服务|后端|api)/i.test(t) ||
    /刚刚生成.*(?:预览|效果|运行)/i.test(t) ||
    /^(?:预览|运行)\s*\S+/i.test(t)
  );
}

export function isPythonPreviewQuestion(text: string): boolean {
  const t = text.trim();
  return (
    /(?:py|python|\.py|后端|api|接口|flask|auth)/i.test(t) &&
    /(?:预览|效果|运行|查看|怎么|如何)/i.test(t)
  );
}

/** 从用户句子里提取预览 hint（如「登录页面」→「登录」） */
export function extractPreviewHint(text: string): string {
  const t = text.trim();
  const patterns = [
    /(?:预览|查看|打开|运行)\s*(?:一下\s*)?(.+?)(?:页面|界面|效果|项目)?\s*$/i,
    /(?:preview|run)\s+(.+)$/i,
    /\/preview\s+(.+)$/i,
  ];
  for (const re of patterns) {
    const m = t.match(re);
    if (m?.[1]?.trim()) return m[1].trim();
  }
  if (/登录|login/i.test(t)) return "login";
  if (/注册|register/i.test(t)) return "register";
  if (/首页|index|home/i.test(t)) return "index";
  return "";
}

export function formatPreviewAssistantReply(res: {
  ok: boolean;
  url?: string | null;
  label?: string | null;
  kind?: string | null;
  entryRel?: string | null;
  command?: string | null;
  error?: string | null;
  guide?: string | null;
  /** 服务已响应 HTTP，但没有可打开的页面（纯接口服务） */
  listening?: boolean;
  /** 服务真实监听的根地址（只用于说明） */
  baseUrl?: string | null;
  plan?: { kind?: string; entryRel?: string; command?: string; label?: string };
}): string {
  const parts: string[] = [];
  if (res.guide?.trim()) parts.push(res.guide.trim());

  if (!res.ok) {
    parts.push(
      `【项目预览】未能启动。\n` +
        `- 原因：${res.error || "未知错误"}\n` +
        `- 请确保项目中有可启动的入口文件或 package.json scripts 命令。`,
    );
    return parts.join("\n\n");
  }

  if (!res.url) {
    // 进程起来了但没有网页：如实说明，绝不能把根地址/接口地址当页面打开。
    parts.push(
      "【项目预览】已启动，但没有可打开的页面入口。",
      res.baseUrl ? `- 监听地址：\`${res.baseUrl}\`（只提供 HTTP 接口）` : "",
      "- 请查看终端输出，或在对话中请求上方接口清单。",
    );
    return parts.filter(Boolean).join("\n");
  }

  parts.push(
    "【项目预览】已启动。",
    `- 方式：${res.label || res.kind || "preview"}`,
    `- 地址：[${res.url}](${res.url})`,
  );
  if (res.entryRel) parts.push(`- 入口：\`${res.entryRel}\``);
  if (res.command) parts.push(`- 命令：\`${res.command}\``);
  if (res.kind === "python") {
    parts.push(
      "",
      "可用 curl 冒烟测试，例如：",
      "```bash",
      "curl -s http://127.0.0.1:5000/health",
      'curl -s -X POST http://127.0.0.1:5000/api/auth/login_by_phone -H "Content-Type: application/json" -d \'{"phone_number":"13800000000","verification_code":"123456"}\'',
      "```",
    );
  }
  parts.push("", "发送「停止预览」可关闭本地静态服务；Python/Node dev 进程需自行在终端结束。");
  return parts.join("\n");
}

export async function performProjectPreview(
  api: DesktopApi,
  userLine: string,
  opts?: { entryRel?: string; preferStatic?: boolean; preferPython?: boolean },
): Promise<{
  ok: boolean;
  displayText: string;
  url?: string | null;
  error?: string | null;
}> {
  if (!api.workspaceStartPreview) {
    return {
      ok: false,
      displayText: `【项目预览】${PROJECT_PREVIEW_UNSUPPORTED}`,
      error: "RPC 不可用",
    };
  }
  const hint = extractPreviewHint(userLine);
  const preferPython = opts?.preferPython ?? isPythonPreviewQuestion(userLine);
  const preferStatic =
    opts?.preferStatic ??
    (!preferPython && /页面|html|登录|register|静态|界面|效果/i.test(userLine));
  const res = await api.workspaceStartPreview({
    hint,
    preferStatic,
    preferPython,
    entryRel: opts?.entryRel,
  });
  const displayText = formatPreviewAssistantReply(res);
  if (res.ok && res.url) {
    // 服务端返回的已是可打开的入口地址（FastAPI 根路径 404 时会落到 /docs）。
    // 与 Cursor 一致：先尝试工作台内嵌浏览器，非工作台环境再退回系统浏览器。
    if (!openWorkbenchBrowserUrl(res.url)) await openExternalUrl(res.url);
  } else if (res.error && /未知 RPC|workspace:startPreview/i.test(res.error)) {
    return {
      ok: false,
      displayText: `【项目预览】${PROJECT_PREVIEW_API_MISSING}`,
      url: null,
      error: res.error,
    };
  }
  return {
    ok: Boolean(res.ok && res.url),
    displayText,
    url: res.url,
    error: res.error,
  };
}

export function isStopPreviewMessage(text: string): boolean {
  const t = text.trim();
  return /^(?:停止预览|关闭预览|\/preview-stop)\s*[!！。.]*$/iu.test(t);
}

export async function performStopPreview(api: DesktopApi): Promise<string> {
  if (!api.workspaceStopPreview) {
    return `【项目预览】${PROJECT_PREVIEW_STOP_UNSUPPORTED}`;
  }
  await api.workspaceStopPreview();
  return "【项目预览】已停止本地静态预览服务。";
}
