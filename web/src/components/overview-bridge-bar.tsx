import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useBridge } from "@/hooks/use-bridge";
import { useDesktopReady } from "@/hooks/desktop-ready";
import { getDesktop } from "@/lib/desktop-api";
import { cn } from "@/lib/utils";

export function OverviewBridgeBar() {
  const bridge = useBridge();
  const desktopReady = useDesktopReady();
  const canRunDoctor = desktopReady && typeof getDesktop()?.claudeCodeDoctor === "function";
  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState("");

  async function runDoctor() {
    const api = getDesktop();
    if (!api?.claudeCodeDoctor || running) return;
    setRunning(true);
    setOutput("");
    try {
      const result = await api.claudeCodeDoctor();
      setOutput(result.content?.trim() || result.error?.trim() || "诊断未返回结果");
    } catch (error) {
      setOutput(error instanceof Error ? error.message : String(error));
    } finally {
      setRunning(false);
    }
  }

  return (
    <section className="space-y-3 rounded-xl border border-border bg-surface-elevated px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          本机服务
          <span
            className={cn(
              "text-xs font-normal text-muted-foreground",
              bridge.online && "text-success",
            )}
          >
            {bridge.online ? "已连接" : !desktopReady || bridge.connecting ? "连接中" : "未连接"}
          </span>
        </h2>
        {canRunDoctor && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!bridge.online || running}
            onClick={() => void runDoctor()}
          >
            {running ? "正在诊断…" : "运行 CLI 诊断"}
          </Button>
        )}
      </div>
      {output && (
        <div className="space-y-2" role="status">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-medium">诊断结果</h3>
            <Button type="button" size="sm" variant="ghost" onClick={() => setOutput("")}>
              收起
            </Button>
          </div>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-secondary/30 p-3 font-mono text-xs">
            {output}
          </pre>
        </div>
      )}
    </section>
  );
}
