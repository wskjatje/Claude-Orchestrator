import { useMemo, useState } from "react";
import { Play, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { AgentStemCombobox } from "@/components/agent-stem-combobox";
import { McpNameMultiSelect } from "@/components/mcp-name-multi-select";
import { RequiredMark } from "@/components/required-mark";
import { SkillStemMultiSelect } from "@/components/skill-stem-multi-select";
import type { ClaudeAgentRow } from "@/hooks/use-claude-agent-list";
import type { ClaudeMcpRow } from "@/hooks/use-claude-mcp-list";
import type { ClaudeSkillRow } from "@/hooks/use-claude-skill-list";
import {
  dedupeSkillStems,
  resolveChainStepSkills,
  suggestedMcpIdsForAgent,
  suggestedSkillStemsForAgent,
} from "@/lib/agent-skill-defaults";
import { cn } from "@/lib/utils";

import { type PlanConfirmStep } from "@/lib/chain-plan-confirm";

function PreviewStepsEditor({
  steps,
  agents,
  skills,
  mcps,
  onStepsChange,
}: {
  steps: PlanConfirmStep[];
  agents: ClaudeAgentRow[];
  skills: ClaudeSkillRow[];
  mcps: ClaudeMcpRow[];
  onStepsChange: (s: PlanConfirmStep[]) => void;
}) {
  const availableSkillStems = useMemo(() => new Set(skills.map((s) => s.stem)), [skills]);
  const availableMcpIds = useMemo(
    () =>
      new Set(
        mcps
          .filter((m) => m.enabled !== false)
          .map((m) => m.name)
          .filter(Boolean),
      ),
    [mcps],
  );

  return (
    <div className="space-y-2">
      {steps.map((step, i) => {
        const stepSkills = step.agentName
          ? resolveChainStepSkills(step.agentName, agents, availableSkillStems, step.skills)
          : [];
        const suggestedMcps = step.agentName
          ? suggestedMcpIdsForAgent(step.agentName, agents, availableMcpIds)
          : [];
        return (
          <div key={i} className="space-y-2 rounded-lg border border-border p-3">
            <div className="flex items-center justify-between">
              <span className="font-mono text-[11px] text-muted-foreground">步骤 {i + 1}</span>
              <button
                type="button"
                disabled={steps.length <= 1}
                className="text-muted-foreground hover:text-destructive disabled:opacity-40"
                onClick={() => onStepsChange(steps.filter((_, j) => j !== i))}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <div>
                <div className="mb-1 text-[11px] text-muted-foreground">
                  Agent <RequiredMark />
                </div>
                <AgentStemCombobox
                  value={step.agentName}
                  agents={agents}
                  placeholder="选择或搜索 Agent"
                  onChange={(stem) =>
                    onStepsChange(
                      steps.map((x, j) => {
                        if (j !== i) return x;
                        const row = agents.find((a) => a.stem === stem);
                        return {
                          ...x,
                          agentName: stem,
                          skills: suggestedSkillStemsForAgent(
                            stem,
                            availableSkillStems,
                            row?.skills,
                            row?.resolvedSkills,
                          ),
                          mcps: x.mcps.length
                            ? x.mcps
                            : suggestedMcpIdsForAgent(stem, agents, availableMcpIds),
                        };
                      }),
                    )
                  }
                />
              </div>
              <input
                value={step.taskId}
                onChange={(e) =>
                  onStepsChange(
                    steps.map((x, j) => (j === i ? { ...x, taskId: e.target.value } : x)),
                  )
                }
                placeholder="任务编号（可选）"
                className="h-8 rounded-md border border-border bg-background px-2 font-mono text-[12px] outline-none focus:border-primary"
              />
            </div>
            <SkillStemMultiSelect
              value={stepSkills}
              skills={skills}
              disabled={!step.agentName}
              placeholder={step.agentName ? "选择或搜索 Skill" : "请先选择 Agent"}
              onChange={(stems) =>
                onStepsChange(
                  steps.map((x, j) => (j === i ? { ...x, skills: dedupeSkillStems(stems) } : x)),
                )
              }
            />
            <div className="space-y-1">
              <McpNameMultiSelect
                value={step.mcps}
                mcps={mcps}
                placeholder="关联 MCP（可选）"
                onChange={(names) =>
                  onStepsChange(steps.map((x, j) => (j === i ? { ...x, mcps: names } : x)))
                }
              />
              {suggestedMcps.length && !step.mcps.length ? (
                <button
                  type="button"
                  className="text-[10.5px] text-primary hover:underline"
                  onClick={() =>
                    onStepsChange(
                      steps.map((x, j) => (j === i ? { ...x, mcps: suggestedMcps } : x)),
                    )
                  }
                >
                  应用 Agent 建议 MCP：{suggestedMcps.join("、")}
                </button>
              ) : null}
            </div>
            <textarea
              value={step.instruction}
              onChange={(e) =>
                onStepsChange(
                  steps.map((x, j) => (j === i ? { ...x, instruction: e.target.value } : x)),
                )
              }
              rows={3}
              placeholder="本步要做什么"
              className="w-full resize-y rounded-md border border-border bg-background p-2 text-[12px] outline-none focus:border-primary"
            />
          </div>
        );
      })}
      <button
        type="button"
        onClick={() =>
          onStepsChange([
            ...steps,
            { agentName: "", taskId: "", instruction: "", skills: [], mcps: [] },
          ])
        }
        className={cn(
          "inline-flex w-full items-center justify-center gap-1 rounded-lg border border-dashed border-border py-2 text-[12px] text-muted-foreground hover:border-primary/40",
        )}
      >
        <Plus className="h-3.5 w-3.5" /> 添加步骤
      </button>
    </div>
  );
}

export function ChainPlanConfirmDialog({
  chainName,
  model,
  steps,
  warnings,
  agents,
  skills,
  mcps,
  onStepsChange,
  onRegenerate,
  onConfirm,
  onClose,
}: {
  chainName: string;
  model?: string | null;
  steps: PlanConfirmStep[];
  warnings?: string[];
  agents: ClaudeAgentRow[];
  skills: ClaudeSkillRow[];
  mcps: ClaudeMcpRow[];
  onStepsChange: (steps: PlanConfirmStep[]) => void;
  onRegenerate?: () => void;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const [confirmed, setConfirmed] = useState<boolean[]>([]);
  const valid =
    steps.length > 0 && steps.every((step) => step.agentName.trim() && step.instruction.trim());
  const confirmedCount = steps.reduce((n, _step, i) => n + (confirmed[i] ? 1 : 0), 0);
  const allConfirmed = valid && confirmedCount === steps.length;

  const handleStepsChange = (next: PlanConfirmStep[]) => {
    setConfirmed(next.map(() => false));
    onStepsChange(next);
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-foreground/30 backdrop-blur-sm" onClick={onClose} />
      <div className="relative flex max-h-[88vh] w-full max-w-2xl flex-col rounded-xl border border-border bg-surface-elevated shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="min-w-0">
            <div className="truncate text-[13px] font-semibold">执行计划预览</div>
            <div className="truncate text-[11px] text-muted-foreground">
              {chainName}
              {model ? ` · 规划模型 ${model}` : ""}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1.5 text-muted-foreground hover:bg-secondary"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="flex-1 space-y-2 overflow-y-auto p-4">
          <p className="text-[11.5px] leading-relaxed text-muted-foreground">
            确认的是「任务 + 能力范围 + 模型」。可调整步骤；逐条确认后才会写入本次运行并开始调用。
          </p>
          {warnings?.length ? (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11.5px] leading-relaxed text-amber-900 dark:text-amber-100">
              {warnings.map((line) => (
                <p key={line}>{line}</p>
              ))}
            </div>
          ) : null}
          <PreviewStepsEditor
            steps={steps}
            agents={agents}
            skills={skills}
            mcps={mcps}
            onStepsChange={handleStepsChange}
          />
          <div className="mt-3 space-y-2">
            <div className="flex items-center justify-between">
              <div className="text-[12px] font-medium">逐条确认任务与能力范围</div>
              <button
                type="button"
                onClick={() => setConfirmed(steps.map(() => true))}
                disabled={!valid}
                className="text-[11px] text-primary hover:underline disabled:opacity-40"
              >
                全部确认
              </button>
            </div>
            {steps.map((step, index) => {
              const scopeMatch = step.instruction.match(/(?:^|\n)\s*操作范围[：:]\s*([\s\S]*)$/);
              const scope = scopeMatch ? scopeMatch[1].trim() : "";
              const taskText = scopeMatch
                ? step.instruction.slice(0, scopeMatch.index).trim()
                : step.instruction;
              const effectiveSkills =
                step.capability?.skills?.map((s) => s.displayName || s.stem).filter(Boolean) ??
                step.skills;
              const missingSkills = step.capability?.missingSkills ?? [];
              const effectiveMcps =
                step.capability?.mcps?.map((m) => m.id).filter(Boolean) ?? step.mcps;
              return (
                <label
                  key={`${index}-${step.taskId || step.agentName}`}
                  className="flex cursor-pointer items-start gap-2 rounded-lg border border-border px-3 py-2 hover:bg-secondary/40"
                >
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={Boolean(confirmed[index])}
                    onChange={() =>
                      setConfirmed((prev) =>
                        steps.map((_step, i) => (i === index ? !prev[i] : Boolean(prev[i]))),
                      )
                    }
                  />
                  <span className="min-w-0">
                    <span className="block font-mono text-[11px] text-muted-foreground">
                      {step.taskId || `第 ${index + 1} 步`} · {step.agentName || "未选择 Agent"}
                      {step.model ? ` · ${step.model}` : ""}
                    </span>
                    <span className="mt-0.5 line-clamp-3 block text-[11.5px] leading-relaxed text-foreground/80">
                      {taskText || "（未填写任务说明）"}
                    </span>
                    <span className="mt-1 block text-[11px] leading-relaxed text-muted-foreground">
                      Skill：{effectiveSkills.length ? effectiveSkills.join("、") : "无"}
                      {" · "}
                      MCP：{effectiveMcps.length ? effectiveMcps.join("、") : "无"}
                    </span>
                    {missingSkills.length ? (
                      <span className="mt-0.5 block text-[11px] text-destructive">
                        缺失 Skill：{missingSkills.join("、")}
                      </span>
                    ) : null}
                    {(step.capability?.missingMcps?.length ?? 0) > 0 ? (
                      <span className="mt-0.5 block text-[11px] text-destructive">
                        缺失 MCP：{step.capability!.missingMcps!.join("、")}
                      </span>
                    ) : null}
                    {scope ? (
                      <span className="mt-1 block rounded bg-secondary/60 px-2 py-1 text-[11px] leading-relaxed text-muted-foreground">
                        操作范围：{scope}
                      </span>
                    ) : null}
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-border px-3 py-2 text-[12.5px] hover:bg-secondary"
          >
            取消
          </button>
          {onRegenerate ? (
            <button
              type="button"
              onClick={onRegenerate}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[12.5px] hover:bg-secondary"
            >
              <RefreshCw className="h-3.5 w-3.5" /> 重新生成
            </button>
          ) : null}
          <button
            type="button"
            disabled={!allConfirmed}
            onClick={onConfirm}
            className="btn-gradient-primary inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-[12.5px] font-semibold disabled:opacity-40"
          >
            <Play className="h-3.5 w-3.5" />
            {allConfirmed ? "确认执行" : `确认执行（${confirmedCount}/${steps.length}）`}
          </button>
        </div>
      </div>
    </div>
  );
}
