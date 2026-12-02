import { useEffect, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { AppShell, PageHeader } from "@/components/app-shell";
import { OverviewSection } from "@/components/overview-ui";
import { Button } from "@/components/ui/button";
import { useDesktopReady } from "@/hooks/desktop-ready";
import { getDesktop } from "@/lib/desktop-api";
import { pageTitle } from "@/lib/ui-copy";
import type { UpdateStatus } from "@/types/desktop";

export const Route = createFileRoute("/help")({
  head: () => ({ meta: [{ title: pageTitle("帮助") }] }),
  component: HelpPage,
});

const shortcuts = [
  { label: "转到文件", keys: "⌘P / Ctrl+P" },
  { label: "命令面板", keys: "⌘⇧P / Ctrl+Shift+P" },
  { label: "搜索工作区", keys: "⌘⇧F / Ctrl+Shift+F" },
  { label: "保存文件", keys: "⌘S / Ctrl+S" },
  { label: "切换终端", keys: "⌘` / Ctrl+`" },
  { label: "切换对话模式", keys: "Shift+Tab" },
] as const;

function describeUpdateStatus(status: UpdateStatus): string | undefined {
  switch (status.state) {
    case "checking":
      return "正在检查更新…";
    case "available":
      return "发现新版本";
    case "downloading":
      return `正在下载更新 ${Math.round(status.progress?.percent ?? 0)}%`;
    case "downloaded":
      return status.version ? `v${status.version} 已下载` : "更新已下载";
    case "up-to-date":
      return "已是最新版本";
    case "error":
      return `检查更新失败：${status.error || "网络或更新源不可用"}`;
    default:
      return undefined;
  }
}

function HelpPage() {
  const desktopReady = useDesktopReady() && typeof getDesktop()?.checkForUpdates === "function";
  const [status, setStatus] = useState<UpdateStatus | null>(null);

  useEffect(() => {
    if (!desktopReady) return;
    const api = getDesktop();
    let active = true;
    let receivedEvent = false;
    const unsubscribe = api?.onUpdateStatus?.((next) => {
      receivedEvent = true;
      if (active) setStatus(next);
    });
    void api
      ?.getUpdateStatus?.()
      .then((next) => {
        if (active && !receivedEvent) setStatus(next);
      })
      .catch(() => {});
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [desktopReady]);

  const version = status?.currentVersion || import.meta.env.VITE_APP_VERSION;
  const updateBusy =
    status?.state === "checking" ||
    status?.state === "available" ||
    status?.state === "downloading";
  const updateCopy = status ? describeUpdateStatus(status) : undefined;

  return (
    <AppShell>
      <PageHeader title="帮助" />
      <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-5 sm:px-6">
        <OverviewSection title="键盘快捷键">
          <dl className="divide-y divide-border rounded-lg border border-border">
            {shortcuts.map(({ label, keys }) => (
              <div
                key={label}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
              >
                <dt className="text-sm">{label}</dt>
                <dd>
                  <kbd className="rounded border border-border bg-secondary px-1.5 py-0.5 font-mono text-xs">
                    {keys}
                  </kbd>
                </dd>
              </div>
            ))}
          </dl>
        </OverviewSection>

        {version || status ? (
          <OverviewSection title="应用版本">
            <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border px-4 py-3">
              <div className="min-w-0 space-y-1">
                {version && <p className="font-mono text-sm">v{version}</p>}
                {updateCopy && (
                  <p role="status" className="break-words text-sm text-muted-foreground">
                    {updateCopy}
                  </p>
                )}
              </div>
              {desktopReady &&
                status &&
                status.state !== "disabled" &&
                (status.state === "downloaded" ? (
                  <Button size="sm" onClick={() => void getDesktop()?.installUpdate?.()}>
                    重启并安装
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={updateBusy}
                    onClick={() => void getDesktop()?.checkForUpdates?.({ manual: true })}
                  >
                    检查更新
                  </Button>
                ))}
            </div>
          </OverviewSection>
        ) : null}
      </div>
    </AppShell>
  );
}
