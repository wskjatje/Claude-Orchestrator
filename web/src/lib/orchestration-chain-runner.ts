/**
 * 任务链执行入口：优先在 Bridge 服务端后台跑链，切换页签 / HMR 不中断。
 */
import { toast } from "sonner";
import { getDesktop } from "@/lib/desktop-api";
import { MSG_API_NOT_READY } from "@/lib/ui-copy";
import type { ChainRunPlanStep } from "@/types/desktop";

/** 所有任务链入口共用：入口标识 + 运行输入，统一由服务端 startChainRun 消费 */
export type ChainRunSource =
  | "chains-page"
  | "chat-command"
  | "chat-quick-trigger"
  | "chat-continue"
  | "wbs-sync"
  | "resume";

export type ChainRunOptions = {
  skipConfirm?: boolean;
  pinnedSessionId?: string;
  resumeOnly?: boolean;
  inputs?: Record<string, string>;
  source?: ChainRunSource;
  /** 预览确认后的本次执行计划（固定步骤与自动分发共用） */
  plan?: ChainRunPlanStep[];
  /** 服务端现场生成计划（聊天等无预览入口） */
  autoPlan?: boolean;
  /** 强制重新生成计划 */
  replan?: boolean;
};

let chainRunning = false;
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((fn) => fn());
}

export function subscribeChainExecution(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 由 Provider 轮询 / WebSocket 同步服务端状态 */
export function setChainRunningFromServer(running: boolean) {
  if (chainRunning === running) return;
  chainRunning = running;
  notify();
}

export function isChainExecutionRunning() {
  return chainRunning;
}

export function requestStopChainExecution() {
  const api = getDesktop();
  if (api?.orchestrationStopChainRun) {
    void api.orchestrationStopChainRun();
    return;
  }
}

export type ChainStartResult = {
  /** 服务端确实进入执行（含「已经在下一次轮询可见的 running」） */
  started: boolean;
  completed?: boolean;
  error?: string | null;
};

export async function runOrchestrationChainInBackground(
  opts?: ChainRunOptions,
): Promise<ChainStartResult> {
  const api = getDesktop();
  if (!api) {
    toast.error("未连接桌面能力，无法执行任务链。");
    return { started: false, error: "未连接桌面能力" };
  }

  if (chainRunning) {
    toast.info("任务链已在后台执行中。");
    return { started: true };
  }

  const settings = await api.getChatSettings();
  const mode = settings.orchestrationMode === "local-mcp" ? "local-mcp" : "claude-code";

  if (
    !opts?.skipConfirm &&
    !confirm(
      mode === "claude-code"
        ? "将从任务链状态依次调用 Agent 执行（可能较久）。是否继续？"
        : "将以本地 MCP 模式依次调用 Agent 执行（可能较久）。是否继续？",
    )
  ) {
    return { started: false };
  }

  if (typeof api.orchestrationStartChainRun !== "function") {
    toast.error(MSG_API_NOT_READY);
    return { started: false, error: MSG_API_NOT_READY };
  }

  try {
    const started = await api.orchestrationStartChainRun({
      pinnedSessionId: opts?.pinnedSessionId?.trim() || undefined,
      ...(opts?.resumeOnly ? { resumeOnly: true } : {}),
      ...(opts?.inputs ? { inputs: opts.inputs } : {}),
      ...(opts?.source ? { source: opts.source } : {}),
      ...(opts?.plan ? { plan: opts.plan } : {}),
      ...(opts?.autoPlan ? { autoPlan: true } : {}),
      ...(opts?.replan ? { replan: true } : {}),
    });
    if (!started.ok) {
      toast.error(started.error || "启动任务链失败");
      return { started: false, error: started.error ?? null };
    }
    if (started.completed) {
      toast.info("任务链已完成，没有剩余步骤。");
      return { started: false, completed: true };
    }
    setChainRunningFromServer(true);
    toast.success("任务链已在服务端后台执行，切换页签不会中断。");
    return { started: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    toast.error(`启动任务链失败：${msg || "未知错误"}`);
    return { started: false, error: msg || "未知错误" };
  }
}
