/**
 * 从自主学习回复中解析结构化链优化建议，并应用到活跃链定义步骤。
 */
import type { DesktopApi } from "@/types/desktop";

export type ChainOptimizationSuggestion = {
  taskId?: string;
  agentName?: string;
  addSkills?: string[];
  removeSkills?: string[];
  addMcps?: string[];
  removeMcps?: string[];
  note?: string;
};

const BLOCK_RE =
  /```(?:json)?\s*(\{[\s\S]*?"chainOptimizations"\s*:\s*\[[\s\S]*?\][\s\S]*?\})\s*```/i;

export function parseChainOptimizations(text: string): ChainOptimizationSuggestion[] {
  const raw = String(text || "");
  const fenced = raw.match(BLOCK_RE);
  const candidate =
    fenced?.[1] || raw.match(/\{[\s\S]*"chainOptimizations"\s*:\s*\[[\s\S]*\][\s\S]*\}/)?.[0];
  if (!candidate) return [];
  try {
    const parsed = JSON.parse(candidate) as { chainOptimizations?: unknown };
    if (!Array.isArray(parsed.chainOptimizations)) return [];
    return parsed.chainOptimizations
      .filter((item) => item && typeof item === "object")
      .map((item) => {
        const row = item as Record<string, unknown>;
        return {
          taskId: row.taskId != null ? String(row.taskId) : undefined,
          agentName: row.agentName != null ? String(row.agentName) : undefined,
          addSkills: Array.isArray(row.addSkills) ? row.addSkills.map(String) : undefined,
          removeSkills: Array.isArray(row.removeSkills) ? row.removeSkills.map(String) : undefined,
          addMcps: Array.isArray(row.addMcps) ? row.addMcps.map(String) : undefined,
          removeMcps: Array.isArray(row.removeMcps) ? row.removeMcps.map(String) : undefined,
          note: row.note != null ? String(row.note) : undefined,
        };
      });
  } catch {
    return [];
  }
}

function uniq(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const t = item.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/** 把建议合并进链定义 steps（按 taskId 或 agentName 对齐） */
export async function applyChainOptimizations(
  api: DesktopApi,
  suggestions: ChainOptimizationSuggestion[],
): Promise<{ ok: boolean; applied: number; error?: string }> {
  if (!suggestions.length) return { ok: true, applied: 0 };
  if (!api.orchestrationLoadChain || !api.orchestrationUpdateChain) {
    return { ok: false, applied: 0, error: "任务链接口不可用" };
  }
  const loaded = await api.orchestrationLoadChain();
  if (!loaded.ok || !loaded.state) {
    return { ok: false, applied: 0, error: loaded.error || "无活跃任务链" };
  }
  const listed = await api.orchestrationListChains?.();
  const chainId = listed?.activeChainId;
  if (!chainId) return { ok: false, applied: 0, error: "没有活跃链 id" };

  const steps = Array.isArray(loaded.state.steps) ? [...loaded.state.steps] : [];
  if (!steps.length) return { ok: true, applied: 0 };

  let applied = 0;
  for (const tip of suggestions) {
    const idx = steps.findIndex((step) => {
      if (tip.taskId && String(step.taskId || "") === tip.taskId) return true;
      if (tip.agentName && String(step.agentName || "") === tip.agentName) return true;
      return false;
    });
    if (idx < 0) continue;
    const step = { ...steps[idx] };
    let skills = [...(step.skills || [])];
    let mcps = [...(step.mcps || [])];
    if (tip.addSkills?.length) skills = uniq([...skills, ...tip.addSkills]);
    if (tip.removeSkills?.length) {
      const drop = new Set(tip.removeSkills.map((s) => s.trim()));
      skills = skills.filter((s) => !drop.has(s));
    }
    if (tip.addMcps?.length) mcps = uniq([...mcps, ...tip.addMcps]);
    if (tip.removeMcps?.length) {
      const drop = new Set(tip.removeMcps.map((s) => s.trim()));
      mcps = mcps.filter((s) => !drop.has(s));
    }
    steps[idx] = { ...step, skills, mcps };
    applied += 1;
  }

  if (!applied) return { ok: true, applied: 0 };

  const r = await api.orchestrationUpdateChain({
    id: chainId,
    state: {
      ...loaded.state,
      steps,
    },
  });
  if (!r.ok) return { ok: false, applied: 0, error: r.error || "更新链失败" };
  return { ok: true, applied };
}
