import { useDesktopReady } from "@/hooks/desktop-ready";
import { useEffect, useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { AppShell, PageHeader } from "@/components/app-shell";
import { OverviewSection } from "@/components/overview-ui";
import {
  ExternalLink,
  BookOpen,
  Github,
  MessageSquare,
  Bot,
  Sparkles,
  Workflow,
  Server,
  Keyboard,
  Info,
  Globe,
  type LucideIcon,
} from "lucide-react";
import { HELP_SECTION_DESC, PAGE_DESC } from "@/lib/ui-copy";
import { getDesktop } from "@/lib/desktop-api";
import { openExternalUrl } from "@/lib/open-external";
import type { UpdateStatus } from "@/types/desktop";

export const Route = createFileRoute("/help")({
  head: () => ({ meta: [{ title: "帮助与链接 · Claude Orchestrator" }] }),
  component: HelpPage,
});

/** 构建时由 vite.config 从 desktop/package.json 注入；Electron 内优先展示主进程返回的版本 */
const FALLBACK_APP_VERSION = String(import.meta.env.VITE_APP_VERSION || "0.0.0");

/** 把更新状态翻译成一行可读说明（与 desktop/updater.mjs 的状态机一一对应） */
function describeUpdateStatus(status: UpdateStatus | null, desktopReady: boolean): string {
  if (!desktopReady) return "仅在桌面应用中可用";
  if (!status) return "点击检查更新";
  switch (status.state) {
    case "checking":
      return "正在检查更新…";
    case "available":
      return `发现新版本${status.version ? ` v${status.version}` : ""}，正在下载`;
    case "downloading":
      return `正在下载更新 ${Math.round(status.progress?.percent ?? 0)}%`;
    case "downloaded":
      return `${status.version ? `v${status.version} ` : ""}已下载，点击重启安装`;
    case "up-to-date":
      return "已是最新版本";
    case "error":
      return `检查更新失败：${status.error || "网络或更新源不可用"}`;
    case "disabled":
      return status.disabledReason === "dev" ? "开发模式不检查更新" : "当前环境未启用自动更新";
    default:
      return "点击检查更新";
  }
}

type CardItem = {
  label: string;
  desc: string;
  href?: string;
  keys?: string;
  value?: string;
  onClick?: () => void;
};

type CardGroup = {
  title: string;
  icon: LucideIcon;
  items: CardItem[];
};

const externalLinkGroups: CardGroup[] = [
  {
    title: "官方文档",
    icon: BookOpen,
    items: [
      { label: "Claude Code 文档", href: "https://docs.claude.com", desc: "官方手册与 API" },
      { label: "Anthropic 控制台", href: "https://console.anthropic.com", desc: "API Key 与用量" },
      { label: "MCP 协议规范", href: "https://modelcontextprotocol.io", desc: "工具协议与示例" },
    ],
  },
  {
    title: "本机运行时",
    icon: Server,
    items: [
      { label: "Ollama", href: "https://ollama.com", desc: "本机模型守护进程" },
      { label: "Ollama GitHub", href: "https://github.com/ollama/ollama", desc: "源码与模型库" },
      {
        label: "Claude CLI（npm）",
        href: "https://www.npmjs.com/package/@anthropic-ai/claude-code",
        desc: "claude / doctor 命令",
      },
    ],
  },
  {
    title: "社区",
    icon: MessageSquare,
    items: [
      {
        label: "Claude Code 社区",
        href: "https://github.com/anthropics/claude-code",
        desc: "官方仓库与讨论",
      },
      {
        label: "awesome-claude-code",
        href: "https://github.com/hesreallyhim/awesome-claude-code",
        desc: "技能与智能体合集",
      },
      { label: "Anthropic Discord", href: "https://www.anthropic.com/discord", desc: "官方社区" },
    ],
  },
];

const shortcutGroups: CardGroup[] = [
  {
    title: "对话与输入",
    icon: MessageSquare,
    items: [
      { label: "发送", keys: "Enter", desc: "提交当前输入（Shift+Enter 换行）" },
      { label: "终端选区到对话", keys: "⌘L", desc: "将终端选区添加到对话" },
    ],
  },
  {
    title: "工作台",
    icon: Keyboard,
    items: [
      { label: "转到文件", keys: "⌘P / Ctrl+P", desc: "按路径模糊打开工作区文件（含已打开 tab）" },
      { label: "命令面板", keys: "⌘⇧P / Ctrl+Shift+P", desc: "已接线工作台动作（无灰项占位）" },
      { label: "侧栏搜索", keys: "⌘⇧F / Ctrl+Shift+F", desc: "打开左侧搜索面板" },
      { label: "切换左侧栏", keys: "⌘B / Ctrl+B", desc: "显示或隐藏资源管理器" },
      { label: "切换终端", keys: "⌘` / Ctrl+`", desc: "显示或隐藏底部终端面板" },
      { label: "保存当前文件", keys: "⌘S / Ctrl+S", desc: "保存编辑器中的活动文件" },
      {
        label: "Inline Edit",
        keys: "⌘K / Ctrl+K",
        desc: "选区改代码（Ask 只读 / Agent 写盘 / Plan 改缓冲后保存）",
      },
      {
        label: "格式化文档",
        keys: "⇧⌥F / Shift+Alt+F",
        desc: "TS/JS Language Service 格式化；其它语言不显示入口",
      },
      { label: "转到实现", keys: "⌘F12 / Ctrl+F12", desc: "TS/JS Language Service；无结果硬提示" },
      {
        label: "调用层次结构",
        keys: "⇧⌥H / Shift+Alt+H",
        desc: "TS/JS 或已配置 LSP 的 Python/Go/Rust；命令面板亦可；无假树",
      },
      { label: "跳转到定义", keys: "F12", desc: "Language Service 优先，失败再静态解析" },
      {
        label: "问题 → 对话",
        keys: "Shift+点状态栏",
        desc: "预填 @problems；问题面板亦有添加按钮",
      },
      {
        label: "检查点",
        desc: "点气泡进编辑；点 Icon / 重发时确认；取消编辑可恢复；命令面板「恢复会话检查点」",
      },
      {
        label: "气泡右键",
        desc: "用户：复制/编辑/重发；助手：复制、有围栏才写入、可解析才生成链；无灰项",
      },
      {
        label: "Agent / Ask / Plan",
        desc: "Agent 直接改盘；Ask 只读；Plan 先方案 Accept 后落盘；Shift+Tab 切换",
      },
      {
        label: "Plan · Build",
        desc: "Plan 方案落盘后 Composer 底栏 Build 执行；Open 打开方案文件",
      },
      {
        label: "终端模式徽章",
        desc: "底栏 PTY / PTY·py / PIPE；PIPE 时可点徽章或菜单复制 node-pty 安装命令",
      },
      { label: "Diff Review", desc: "Plan 待审或写后对照；对话卡 Keep/Undo" },
    ],
  },
  {
    title: "平台提示",
    icon: Sparkles,
    items: [{ label: "Windows / Linux", desc: "无特殊说明时，将 ⌘ 换为 Ctrl" }],
  },
];

const aboutGroups: CardGroup[] = [
  {
    title: "产品定位",
    icon: Info,
    items: [
      {
        label: "Claude Orchestrator",
        desc: "本机优先：连接 Claude Code 执行对话与工具调用",
      },
      {
        label: "编排能力",
        desc: "统一管理会话、Agent、Skill、任务链与 MCP 工具",
      },
      {
        label: "数据边界",
        desc: "敏感配置与日志保存在本机，不会随 Git 推送",
      },
    ],
  },
  {
    title: "版本与运行时",
    icon: Server,
    items: [
      { label: "应用版本", value: FALLBACK_APP_VERSION, desc: "当前桌面包版本" },
      { label: "Claude CLI", value: "≥ 1.0", desc: "建议保持最新版" },
      {
        label: "本机服务",
        value: "已连接时可用",
        desc: "需启动桌面应用或本机服务",
      },
    ],
  },
  {
    title: "反馈与支持",
    icon: Github,
    items: [
      {
        label: "Anthropic 支持",
        href: "https://support.anthropic.com",
        desc: "Claude 与 API 相关问题",
      },
      {
        label: "Claude Code",
        href: "https://docs.claude.com/en/docs/claude-code",
        desc: "CLI 使用说明与故障排查",
      },
      {
        label: "编排说明",
        desc: "见本页「编排与集成」区块",
      },
    ],
  },
];

const browserGroups: CardGroup[] = [
  {
    title: "Web 预览（iframe）",
    icon: Globe,
    items: [
      {
        label: "外网经代理",
        desc: "不在本机直连外站文档；经工作台代理拉取主文档",
      },
      {
        label: "Cookie / 登录态",
        desc: "不持久化站点 Cookie；登录态与跨页会话受限",
      },
      {
        label: "子资源",
        desc: "图片/脚本等子资源仍可能直连源站",
      },
    ],
  },
  {
    title: "桌面完整能力",
    icon: Server,
    items: [
      {
        label: "WebContentsView",
        desc: "桌面应用内嵌浏览器支持更完整的站点 Cookie 与导航能力",
      },
    ],
  },
];

const guideGroups: CardGroup[] = [
  {
    title: "Agent",
    icon: Bot,
    items: [
      { label: "定义位置", desc: "~/.claude/agents/<stem>.md，Agent 页可编辑" },
      { label: "聊天入口", desc: "/agent <stem> 或底部 Agent 选择器" },
      { label: "执行方式", desc: "云端 Claude Code CLI；本地 Ollama 编排" },
    ],
  },
  {
    title: "Skill · 任务链",
    icon: Workflow,
    items: [
      { label: "Skill 文件", desc: "~/.claude/skills/<stem>.md，Skill 页可搜索" },
      { label: "关联方式", desc: "Agent 勾选后自动带入；任务链每步可指定" },
      { label: "任务链", desc: "多步流水线，WBS 可保存并在页内搜索" },
    ],
  },
  {
    title: "MCP",
    icon: Server,
    items: [
      { label: "配置位置", desc: "本机 ~/.claude/mcp.json；工作区有 .mcp.json 时可在 MCP 页导入" },
      { label: "管理能力", desc: "MCP 页添加预设、健康检查与启用" },
      { label: "外部应用", desc: "模板「外部应用」：打开链接/本机路径；未启用不影响编码" },
      { label: "任务链", desc: "可为单步限定可用 MCP 工具集" },
    ],
  },
];

function HelpPage() {
  const desktopReady = useDesktopReady() && typeof getDesktop()?.checkForUpdates === "function";
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);

  useEffect(() => {
    if (!desktopReady) return;
    const api = getDesktop();
    let alive = true;
    void api
      ?.getUpdateStatus?.()
      .then((status) => {
        if (alive) setUpdateStatus(status);
      })
      .catch(() => {
        /* 主进程未就绪时静默，保留「点击检查更新」 */
      });
    const unsubscribe = api?.onUpdateStatus?.((status) => setUpdateStatus(status));
    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, [desktopReady]);

  const aboutGroupsWithUpdate = useMemo<CardGroup[]>(() => {
    const currentVersion = updateStatus?.currentVersion || FALLBACK_APP_VERSION;
    const updateDesc = describeUpdateStatus(updateStatus, desktopReady);
    const updateAction =
      desktopReady && updateStatus?.state === "downloaded"
        ? () => {
            void getDesktop()?.installUpdate?.();
          }
        : desktopReady
          ? () => {
              void getDesktop()?.checkForUpdates?.({ manual: true });
            }
          : undefined;
    return aboutGroups.map((group) => {
      if (group.title !== "版本与运行时") return group;
      const rest = group.items.filter((item) => item.label !== "应用版本");
      return {
        ...group,
        items: [
          { label: "应用版本", value: currentVersion, desc: "当前桌面包版本" },
          ...(desktopReady ? [{ label: "检查更新", desc: updateDesc, onClick: updateAction }] : []),
          ...rest,
        ],
      };
    });
  }, [desktopReady, updateStatus]);

  return (
    <AppShell>
      <PageHeader title="帮助与链接" description={PAGE_DESC.help} />

      <div className="flex min-h-0 flex-1 flex-col gap-5 px-4 py-5 sm:px-6 lg:px-7">
        <OverviewSection title="编排与集成" description={HELP_SECTION_DESC.guide}>
          <CardGroupGrid groups={guideGroups} />
        </OverviewSection>

        <OverviewSection title="外部资源" description={HELP_SECTION_DESC.external}>
          <CardGroupGrid groups={externalLinkGroups} />
        </OverviewSection>

        <OverviewSection title="键盘快捷键" description={HELP_SECTION_DESC.shortcuts}>
          <CardGroupGrid groups={shortcutGroups} />
        </OverviewSection>

        <OverviewSection title="内嵌浏览器">
          <CardGroupGrid groups={browserGroups} />
        </OverviewSection>

        <OverviewSection title="关于本应用" description={HELP_SECTION_DESC.about}>
          <CardGroupGrid groups={aboutGroupsWithUpdate} />
        </OverviewSection>
      </div>
    </AppShell>
  );
}

function CardGroupGrid({ groups }: { groups: CardGroup[] }) {
  return (
    <div className="grid gap-4 lg:grid-cols-3">
      {groups.map((group) => (
        <CardGroupPanel key={group.title} {...group} />
      ))}
    </div>
  );
}

function CardGroupPanel({ title, icon: Icon, items }: CardGroup) {
  return (
    <div className="flex h-full flex-col rounded-xl border border-border/70 bg-surface/40">
      <div className="flex items-center gap-2 border-b border-border/50 px-4 py-3">
        <Icon className="h-3.5 w-3.5 text-muted-foreground" />
        <h3 className="text-[13px] font-medium text-foreground">{title}</h3>
      </div>
      <ul className="flex-1 divide-y divide-border/60">
        {items.map((item) => (
          <li key={`${title}:${item.label}`}>
            <CardGroupRow {...item} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function CardGroupRow({ label, desc, href, keys, value, onClick }: CardItem) {
  const trailing = keys ? (
    <kbd className="shrink-0 rounded border border-border bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
      {keys}
    </kbd>
  ) : value ? (
    <span className="shrink-0 font-mono text-[11px] text-foreground">{value}</span>
  ) : href ? (
    <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground group-hover:text-primary" />
  ) : null;

  const content = (
    <>
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-foreground group-hover:text-primary">
          {label}
        </div>
        <div className="truncate text-[11px] text-muted-foreground">{desc}</div>
      </div>
      {trailing}
    </>
  );

  if (href || onClick) {
    return (
      <button
        type="button"
        onClick={() => {
          if (onClick) onClick();
          else if (href) void openExternalUrl(href);
        }}
        className="group flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left transition hover:bg-secondary/40"
      >
        {content}
      </button>
    );
  }

  return <div className="flex items-center justify-between gap-3 px-4 py-2.5">{content}</div>;
}
