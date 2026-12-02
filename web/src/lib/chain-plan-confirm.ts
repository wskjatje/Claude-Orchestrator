import type { ClaudeAgentRow } from "@/hooks/use-claude-agent-list";
import { resolveChainStepSkills } from "@/lib/agent-skill-defaults";
import type { ChainRunPlanStep, ChainStepCapability } from "@/types/desktop";

export type PlanConfirmStep = {
  agentName: string;
  taskId: string;
  instruction: string;
  skills: string[];
  mcps: string[];
  depends_on?: string[];
  model?: string | null;
  capability?: ChainStepCapability;
};

export function planStepsFromRunPlan(
  steps: ChainRunPlanStep[] | undefined,
  agents: ClaudeAgentRow[] = [],
): PlanConfirmStep[] {
  if (!Array.isArray(steps)) return [];
  return steps.map((s) => {
    const agentName = String(s.agentName ?? "").trim();
    const planSkills = Array.isArray(s.skills)
      ? s.skills.map((x) => String(x ?? "").trim()).filter(Boolean)
      : [];
    return {
      agentName,
      taskId: String(s.taskId ?? "").trim(),
      instruction: String(s.instruction ?? "").trim(),
      skills: planSkills.length ? planSkills : resolveChainStepSkills(agentName, agents),
      mcps: Array.isArray(s.mcps) ? s.mcps.map((x) => String(x ?? "").trim()).filter(Boolean) : [],
      depends_on: s.depends_on,
      ...(s.model != null ? { model: s.model } : {}),
      ...(s.capability ? { capability: s.capability } : {}),
    };
  });
}

export function toRunPlanSteps(steps: PlanConfirmStep[]): ChainRunPlanStep[] {
  return steps.map((step) => ({
    agentName: step.agentName,
    taskId: step.taskId || undefined,
    instruction: step.instruction,
    skills: step.skills,
    mcps: step.mcps,
    depends_on: step.depends_on,
  }));
}
