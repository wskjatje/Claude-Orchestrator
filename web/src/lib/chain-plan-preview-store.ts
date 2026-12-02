/**
 * 全局「执行计划确认」预览：聊天 / 快捷触发 / WBS / 任务链页共用同一弹窗。
 */
import type { ChainRunPlanStep } from "@/types/desktop";

export type ChainPlanPreviewPayload = {
  chainId: string;
  chainName: string;
  inputs: Record<string, string>;
  pinnedSessionId?: string | null;
  model?: string | null;
  steps: ChainRunPlanStep[];
  warnings?: string[];
  source?: string;
};

type Listener = () => void;

let current: ChainPlanPreviewPayload | null = null;
const listeners = new Set<Listener>();

function emit() {
  for (const fn of listeners) fn();
}

export function getChainPlanPreview(): ChainPlanPreviewPayload | null {
  return current;
}

export function subscribeChainPlanPreview(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function openChainPlanPreview(payload: ChainPlanPreviewPayload): void {
  current = {
    ...payload,
    steps: Array.isArray(payload.steps) ? payload.steps.map((s) => ({ ...s })) : [],
    warnings: payload.warnings ? [...payload.warnings] : [],
  };
  emit();
}

export function updateChainPlanPreviewSteps(steps: ChainRunPlanStep[]): void {
  if (!current) return;
  current = { ...current, steps: steps.map((s) => ({ ...s })) };
  emit();
}

export function closeChainPlanPreview(): void {
  if (!current) return;
  current = null;
  emit();
}
