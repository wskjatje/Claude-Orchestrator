import { useCallback, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { ChainPlanConfirmDialog } from "@/components/chain-plan-confirm-dialog";
import {
  planStepsFromRunPlan,
  toRunPlanSteps,
  type PlanConfirmStep,
} from "@/lib/chain-plan-confirm";
import { useClaudeAgentList } from "@/hooks/use-claude-agent-list";
import { useClaudeMcpList } from "@/hooks/use-claude-mcp-list";
import { useClaudeSkillList } from "@/hooks/use-claude-skill-list";
import { useOrchestrationExecution } from "@/hooks/orchestration-execution";
import { getDesktop } from "@/lib/desktop-api";
import {
  closeChainPlanPreview,
  getChainPlanPreview,
  openChainPlanPreview,
  subscribeChainPlanPreview,
  updateChainPlanPreviewSteps,
} from "@/lib/chain-plan-preview-store";

/** 挂在 OrchestrationExecutionProvider 内：任意入口 openChainPlanPreview 即可弹出同一确认窗 */
export function ChainPlanPreviewHost() {
  const preview = useSyncExternalStore(
    subscribeChainPlanPreview,
    getChainPlanPreview,
    getChainPlanPreview,
  );
  const { agents } = useClaudeAgentList();
  const { skills } = useClaudeSkillList();
  const { mcps } = useClaudeMcpList();
  const { runOrchestrationChain } = useOrchestrationExecution();

  const steps: PlanConfirmStep[] = preview ? planStepsFromRunPlan(preview.steps, agents) : [];

  const onStepsChange = useCallback((next: PlanConfirmStep[]) => {
    updateChainPlanPreviewSteps(toRunPlanSteps(next));
  }, []);

  const onConfirm = useCallback(async () => {
    const latest = getChainPlanPreview();
    if (!latest) return;
    closeChainPlanPreview();
    await runOrchestrationChain({
      skipConfirm: true,
      inputs: latest.inputs,
      pinnedSessionId: latest.pinnedSessionId || undefined,
      plan: latest.steps,
      source: (latest.source as "chains-page") || "chains-page",
    });
  }, [runOrchestrationChain]);

  const onRegenerate = useCallback(async () => {
    if (!preview) return;
    if (!confirm("重新生成会丢掉当前预览里已改的任务与能力范围，是否继续？")) return;
    const api = getDesktop();
    if (!api?.orchestrationPlanChainRun || !api.orchestrationActivateChain) {
      toast.error("无法重新生成计划");
      return;
    }
    const target = preview;
    closeChainPlanPreview();
    const act = await api.orchestrationActivateChain(target.chainId);
    if (!act.ok) {
      toast.error(act.error ?? "无法激活任务链");
      return;
    }
    const r = await api.orchestrationPlanChainRun({
      inputs: target.inputs,
      source: target.source || "chains-page",
      pinnedSessionId: target.pinnedSessionId || undefined,
    });
    if (!r.ok || !r.steps?.length) {
      toast.error(r.error ?? "重新生成失败");
      return;
    }
    openChainPlanPreview({
      chainId: target.chainId,
      chainName: target.chainName,
      inputs: r.inputs ?? target.inputs,
      pinnedSessionId: r.pinnedSessionId ?? target.pinnedSessionId,
      model: r.model,
      steps: r.steps,
      warnings: Array.isArray(r.warnings) ? r.warnings.map(String) : [],
      source: target.source,
    });
  }, [preview]);

  if (!preview) return null;

  return (
    <ChainPlanConfirmDialog
      chainName={preview.chainName}
      model={preview.model}
      steps={steps}
      warnings={preview.warnings}
      agents={agents}
      skills={skills}
      mcps={mcps}
      onStepsChange={onStepsChange}
      onRegenerate={() => void onRegenerate()}
      onConfirm={() => void onConfirm()}
      onClose={() => closeChainPlanPreview()}
    />
  );
}
