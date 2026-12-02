import type { DesktopApi, OrchestrationState } from "@/types/desktop";
import { ingestWorkspaceWritesAndCollapseDisplay } from "@/lib/assistant-reply";
import { buildClaudeCodePrompt } from "@/lib/claude-prompt";
import { maybeToastMissingWorkspaceWrite } from "@/lib/maybe-toast-workspace-write";
import { toast } from "sonner";

/** 与聊天会话 DiskMsg 对齐，供任务链结束后追加自主学习回合 */
export type SelfLearningDiskMsg = {
  role: "user" | "assistant";
  content: string;
  ts: number;
  latencyMs?: number;
  requestError?: boolean;
};

export const AUTO_SELF_LEARNING_STORAGE_KEY = "claude-orchestrator:auto-self-learning";

export function isAutoSelfLearningEnabled(): boolean {
  try {
    return (
      typeof localStorage !== "undefined" &&
      localStorage.getItem(AUTO_SELF_LEARNING_STORAGE_KEY) === "1"
    );
  } catch {
    return false;
  }
}

export function setAutoSelfLearningEnabled(enabled: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (enabled) localStorage.setItem(AUTO_SELF_LEARNING_STORAGE_KEY, "1");
    else localStorage.removeItem(AUTO_SELF_LEARNING_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * 编排模型为 Ollama 标签时，自主学习仍走 Claude Code，须回落到设置中的 CLI 别名。
 */
export function resolveClaudeModelForSelfLearning(
  sessionModelId: string,
  settingsModel: string,
): string {
  const s = sessionModelId.trim();
  if (/^(sonnet|opus|haiku)$/i.test(s)) return s.toLowerCase();
  if (/^claude-/i.test(s)) return s;
  const g = settingsModel.trim();
  if (g && /^(sonnet|opus|haiku)$/i.test(g)) return g.toLowerCase();
  return "sonnet";
}

/** plan-first：优先本次计划步数，其次模板步骤 */
export function chainStepCountForLearning(
  chainState: OrchestrationState | null | undefined,
): number {
  const planLen = Array.isArray(chainState?.plan) ? chainState!.plan!.length : 0;
  if (planLen > 0) return planLen;
  return Array.isArray(chainState?.steps) ? chainState!.steps!.length : 0;
}

/**
 * 任务链结束后自动再跑一轮 self_learning。
 * 产品默认关闭；设置 → 高级 可开启，或 localStorage 写入 `1`。
 */
export async function runAutomatedSelfLearningAfterChain(
  api: DesktopApi,
  opts: {
    orchestrationMode?: "claude-code" | "local-mcp";
    sessionModelId: string;
    chainState: OrchestrationState;
    chainId?: string | null;
    requestId?: string;
  },
): Promise<{ diskMsgs: SelfLearningDiskMsg[] }> {
  if (!isAutoSelfLearningEnabled()) {
    return { diskMsgs: [] };
  }
  if (opts.orchestrationMode === "local-mcp") {
    return {
      diskMsgs: [
        {
          role: "assistant",
          content: "【自主学习跳过】当前为本地模型模式（local-mcp），不要求 Claude CLI 登录。",
          ts: Date.now(),
        },
      ],
    };
  }

  if (typeof api.claudeCodePrompt !== "function") {
    return {
      diskMsgs: [
        {
          role: "assistant",
          content: "【自主学习跳过】当前未暴露 claudeCodePrompt。",
          ts: Date.now(),
          requestError: true,
        },
      ],
    };
  }

  const settings = await api.getChatSettings();
  const model = resolveClaudeModelForSelfLearning(opts.sessionModelId, settings.model ?? "");
  const n = chainStepCountForLearning(opts.chainState);
  const runSteps = opts.chainState.plan?.length
    ? opts.chainState.plan
    : opts.chainState.steps || [];

  let manifestBrief = "";
  const chainId = String(opts.chainId || "").trim();
  if (chainId && api.orchestrationListChainRuns && api.orchestrationGetChainRun) {
    try {
      const listed = await api.orchestrationListChainRuns({ chainId, limit: 1 });
      const latest = listed.ok ? listed.items?.[0] : null;
      if (latest?.runId) {
        const got = await api.orchestrationGetChainRun({ chainId, runId: latest.runId });
        if (got.ok && got.run?.steps?.length) {
          const lines = got.run.steps.map((step, index) => {
            const label =
              step.status === "passed"
                ? "通过"
                : step.status === "failed"
                  ? "失败"
                  : String(step.status || "未执行");
            const err =
              step.status === "failed" && step.error
                ? ` · ${String(step.error).slice(0, 120)}`
                : "";
            const arts = step.artifacts?.length
              ? ` · 产物 ${step.artifacts.slice(0, 3).join("、")}`
              : "";
            return `${index + 1}. [${label}] ${step.agentName || "?"}${step.taskId ? ` · ${step.taskId}` : ""}${err}${arts}`;
          });
          manifestBrief = [
            `最近运行 ${latest.runId}（${latest.status}，通过 ${latest.passedCount}/${latest.stepCount}）`,
            ...lines,
          ].join("\n");
        }
      }
    } catch {
      /* ignore */
    }
  }

  if (!manifestBrief && runSteps.length) {
    manifestBrief = runSteps
      .map((step, index) => {
        const st = step.execution?.status || "pending";
        const label = st === "passed" ? "通过" : st === "failed" ? "失败" : "未执行";
        return `${index + 1}. [${label}] ${step.agentName || "?"}${step.taskId ? ` · ${step.taskId}` : ""}`;
      })
      .join("\n");
  }

  // Token：默认短 checklist；完整 Skill 仅作路径提示，避免每轮硬塞全文
  const skillChecklist = [
    "1. 回顾本链目标与实际结果",
    "2. 对比预期差距（一两句）",
    "3. 提炼一条可迁移经验，写入 ~/.claude/memory/经验库.txt",
    "4. 输出简短总结",
  ].join("\n");

  const userLine = [
    "【系统自动触发·自主学习】",
    "本消息由应用在任务链「全部步骤已执行完毕」后自动下发。",
    "",
    `任务链上下文：共 ${n} 步（plan-first）；链状态 status=${opts.chainState?.status ?? "—"}。`,
    manifestBrief ? `\n【运行清单】\n${manifestBrief}` : "",
    "",
    "【复盘清单】",
    skillChecklist,
    "完整规范见 ~/.claude/skills/self_learning.md（可用 Read；勿在回复中复述全文）。",
    "",
    "若有可落地的链优化，请在总结末尾额外输出一个 json 代码块（不要省略），格式：",
    "```json",
    '{"chainOptimizations":[{"taskId":"t1","addSkills":["stem"],"addMcps":["memory"],"note":"原因"}]}',
    "```",
    '没有建议时输出 {"chainOptimizations":[]}。',
  ]
    .filter(Boolean)
    .join("\n");

  const uiLabel =
    "【系统自动·自主学习】任务链已完成，正在按 ~/.claude/skills/self_learning.md 总结（非手动触发）。";

  const workspaceDir = await api.getWorkspace();
  const prompt = await buildClaudeCodePrompt(api, {
    workspaceDir,
    priorHistory: [],
    userLine,
    skipDefaultRoleBlock: true,
    orchestration: {
      orchestratorModel: model,
      localOllamaModel: settings.localOllamaModel,
      ollamaBase: settings.ollamaBase,
    },
  });

  const diskMsgs: SelfLearningDiskMsg[] = [{ role: "user", content: uiLabel, ts: Date.now() }];

  const started = Date.now();
  let res: {
    ok: boolean;
    content?: string;
    error?: string | null;
    aborted?: boolean;
  };
  try {
    res = await api.claudeCodePrompt({
      prompt,
      model,
      requestId: opts.requestId,
    });
  } catch (e) {
    res = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }

  if (!res.ok) {
    diskMsgs.push({
      role: "assistant",
      content: `【自主学习失败】${res.error || "未知错误"}`,
      ts: Date.now(),
      requestError: true,
    });
    try {
      await api.memoryAppendEvent({
        event: "desktop_self_learning",
        ok: false,
        error: res.error || "unknown",
        stepCount: n,
      });
    } catch {
      /* ignore */
    }
    return { diskMsgs };
  }

  const reply = res.content || "";
  maybeToastMissingWorkspaceWrite(reply);
  const { resolveTurnPolicy } = await import("@/lib/turn-policy");
  const { getWorkbenchInteractionMode } = await import("@/lib/workbench-interaction-mode");
  const learnLine = String(
    (diskMsgs || []).filter((m) => m.role === "user").slice(-1)[0]?.content || "",
  ).trim();
  const learnPolicy = resolveTurnPolicy({
    displayLine: learnLine || "自我学习写盘",
    interactionMode: getWorkbenchInteractionMode(),
    isGeneralTurn: true,
  });
  const displayContent = await ingestWorkspaceWritesAndCollapseDisplay(
    api,
    reply,
    (m) => toast.warning(m, { duration: 12_000 }),
    { allowApply: learnPolicy.autoApplyWrites },
  );
  diskMsgs.push({
    role: "assistant",
    content: displayContent,
    ts: Date.now(),
    latencyMs: Math.max(0, Date.now() - started),
  });

  try {
    const { parseChainOptimizations, applyChainOptimizations } =
      await import("@/lib/chain-optimization-apply");
    const tips = parseChainOptimizations(reply);
    if (tips.length) {
      const applied = await applyChainOptimizations(api, tips);
      if (applied.ok && applied.applied > 0) {
        diskMsgs.push({
          role: "assistant",
          content: `【链优化已应用】已按复盘建议更新 ${applied.applied} 个步骤的 Skill/MCP。`,
          ts: Date.now(),
        });
        toast.success(`已应用 ${applied.applied} 条链优化建议`);
      } else if (!applied.ok && applied.error) {
        diskMsgs.push({
          role: "assistant",
          content: `【链优化未应用】${applied.error}`,
          ts: Date.now(),
          requestError: true,
        });
      }
    }
  } catch {
    /* ignore */
  }

  try {
    await api.memoryAppendEvent({
      event: "desktop_self_learning",
      ok: true,
      stepCount: n,
    });
  } catch {
    /* ignore */
  }

  return { diskMsgs };
}
