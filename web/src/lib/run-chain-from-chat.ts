import type { SavedChainSummary } from "@/types/desktop";
import { getDesktop } from "@/lib/desktop-api";
import { formatChainListForAgent, resolveChainQuery } from "@/lib/agent-chain-catalog";
import { parseChainCommand } from "@/lib/parse-chain-command";
import { syncOfficialGenericChains } from "@/lib/sync-official-chains";
import type { ChainRunOptions } from "@/lib/orchestration-chain-runner";
import { MSG_API_NOT_READY } from "@/lib/ui-copy";
import {
  normalizeChainInputSchema,
  pickChatTaskFieldKey,
  resolveChainInputs,
} from "@/lib/chain-inputs";
import { openChainPlanPreview } from "@/lib/chain-plan-preview-store";

/** 从 `/chain run <id> [任务]` 里拆出链查询与可选任务正文 */
function splitRunQuery(query: string): { chainQuery: string; taskText: string } {
  const raw = String(query || "").trim();
  if (!raw) return { chainQuery: "", taskText: "" };
  const space = raw.search(/\s/);
  if (space < 0) return { chainQuery: raw, taskText: "" };
  return {
    chainQuery: raw.slice(0, space).trim(),
    taskText: raw.slice(space).trim(),
  };
}

/**
 * 聊天任务链命令：list / run。
 * run 生成计划后弹出与任务链页相同的确认窗，不直接开跑。
 */
export async function handleChainChatCommand(
  text: string,
  agentStem: string,
  _runChain: (opts?: ChainRunOptions) => Promise<void>,
): Promise<{ handled: true; assistantText: string } | { handled: false }> {
  const cmd = parseChainCommand(text);
  if (!cmd.matched) return { handled: false };

  const api = getDesktop();
  if (!api?.orchestrationActivateChain || !api.orchestrationPlanChainRun) {
    return {
      handled: true,
      assistantText: MSG_API_NOT_READY,
    };
  }

  await syncOfficialGenericChains();
  const listR = await api.orchestrationListChains?.();
  const savedItems: SavedChainSummary[] = listR?.ok ? (listR.items ?? []) : [];

  if (cmd.action === "list") {
    return { handled: true, assistantText: formatChainListForAgent(agentStem, savedItems) };
  }

  const { chainQuery, taskText } = splitRunQuery(cmd.query);
  const entry = resolveChainQuery(chainQuery, agentStem, savedItems);
  if (!entry) {
    return {
      handled: true,
      assistantText:
        `未找到匹配「${chainQuery || cmd.query}」的任务链。\n\n` +
        formatChainListForAgent(agentStem, savedItems),
    };
  }

  const act = await api.orchestrationActivateChain(entry.id);
  if (!act.ok) {
    return {
      handled: true,
      assistantText: `无法激活任务链「${entry.name}」：${act.error ?? "未知错误"}`,
    };
  }

  const effectiveSteps = act.state?.plan?.length ? act.state.plan : act.state?.steps || [];
  if (
    effectiveSteps.length &&
    effectiveSteps.every((step) => step.execution?.status === "passed")
  ) {
    return { handled: true, assistantText: `任务链「${entry.name}」已完成，没有剩余步骤。` };
  }

  const declaredSchema = normalizeChainInputSchema(act.state?.inputSchema);
  const schema = declaredSchema.length
    ? declaredSchema
    : [{ key: "task", label: "执行任务", required: true, default: "" }];
  const inputs: Record<string, string> = { ...(act.state?.runInputs || {}) };
  if (taskText) {
    const fieldKey = pickChatTaskFieldKey(schema);
    if (fieldKey) inputs[fieldKey] = taskText;
  }
  const resolved = resolveChainInputs(schema, inputs);
  if (!resolved.ok) {
    const missing = schema
      .filter((field) => resolved.missing.includes(field.key))
      .map((field) => `- ${field.label}（{${field.key}}）`)
      .join("\n");
    return {
      handled: true,
      assistantText:
        `任务链「${entry.name}」需要先填写运行输入：\n${missing}\n\n` +
        `请到「任务链」页打开该链填写；或：/chain run ${chainQuery} <内容>`,
    };
  }

  const planned = await api.orchestrationPlanChainRun({
    inputs: resolved.values,
    source: "chat-command",
  });
  if (!planned.ok || !planned.steps?.length) {
    return {
      handled: true,
      assistantText: planned.error || `任务链「${entry.name}」生成执行计划失败。`,
    };
  }

  openChainPlanPreview({
    chainId: entry.id,
    chainName: entry.name,
    inputs: planned.inputs ?? resolved.values,
    pinnedSessionId: planned.pinnedSessionId,
    model: planned.model,
    steps: planned.steps,
    warnings: Array.isArray(planned.warnings) ? planned.warnings.map(String) : [],
    source: "chat-command",
  });

  return {
    handled: true,
    assistantText:
      `已为任务链「${entry.name}」生成执行计划（${planned.steps.length} 步` +
      `${planned.model ? ` · ${planned.model}` : ""}）。\n` +
      `请在弹出的计划预览中核对任务与能力范围，逐条确认后再执行。`,
  };
}
