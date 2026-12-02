/**
 * Agent → ~/.claude/skills 下 Skill 文件 stem 映射（任务链模板与步骤编辑器共用）。
 */
import { getAgentSkillToolBundle } from "@/lib/agent-skill-catalog";

export { getAgentSkillToolBundle, getSkillDefinition } from "@/lib/agent-skill-catalog";
export { AGENT_SKILL_FILE_STEMS } from "@/lib/agent-skill-catalog";

export function dedupeSkillStems(stems: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of stems) {
    const t = String(raw ?? "").trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/**
 * 某 Agent 默认关联的 Skill 文件 stem。
 * 优先用服务端下发的 resolvedSkills / frontmatter；本地 catalog 仅作离线兜底。
 */
export function skillFileStemsForAgent(
  agentStem: string,
  agentSkills?: string[],
  resolvedSkills?: string[],
): string[] {
  const fromResolved = (resolvedSkills ?? []).map((s) => s.trim()).filter(Boolean);
  if (fromResolved.length) return dedupeSkillStems(fromResolved);
  const fromAgent = (agentSkills ?? []).map((s) => s.trim()).filter(Boolean);
  if (fromAgent.length) return dedupeSkillStems(fromAgent);
  const preset = getAgentSkillToolBundle(agentStem)?.skillStems;
  if (preset?.length) return dedupeSkillStems(preset);
  const stem = agentStem.trim();
  return stem ? [stem] : [];
}

/**
 * 合并 Agent 配置 skills 与任务链步骤 skills：Agent 为准，步骤可追加；相同 stem 只保留一个。
 */
export function mergeAgentStepSkills(
  agentStem: string,
  stepSkills: string[] = [],
  agentSkills?: string[],
  availableStems?: Set<string>,
  resolvedSkills?: string[],
): string[] {
  const base = skillFileStemsForAgent(agentStem, agentSkills, resolvedSkills);
  const merged = dedupeSkillStems([...base, ...stepSkills]);
  if (availableStems?.size) return merged.filter((s) => availableStems.has(s));
  return merged;
}

/** 多个 Agent 步骤涉及的 Skill 文件 stem（去重） */
export function allSkillFilesForAgentStems(stems: string[]): string[] {
  const set = new Set<string>();
  for (const stem of stems) {
    for (const s of skillFileStemsForAgent(stem)) set.add(s);
  }
  return [...set];
}

/** 选择 Agent 时默认带入的 Skill（= Agent 配置，不含重复 catalog） */
export function suggestedSkillStemsForAgent(
  agentStem: string,
  availableStems: Set<string>,
  agentSkills?: string[],
  resolvedSkills?: string[],
): string[] {
  return mergeAgentStepSkills(agentStem, [], agentSkills, availableStems, resolvedSkills);
}

/**
 * 任务链步骤有效 Skill：
 * - 步骤显式 skills 非空 → 以步骤为准（可追加/移除 Agent 默认）
 * - 否则回落服务端 resolvedSkills / frontmatter / 预设
 */
export function resolveChainStepSkills(
  agentStem: string,
  agents: { stem: string; skills?: string[]; resolvedSkills?: string[] }[] = [],
  availableStems?: Set<string>,
  stepSkills?: string[],
): string[] {
  const stem = agentStem.trim();
  if (!stem) return [];
  const agentRow = agents.find((a) => a.stem === stem);
  const explicit = dedupeSkillStems(stepSkills ?? []);
  if (explicit.length) {
    if (availableStems?.size) return explicit.filter((s) => availableStems.has(s));
    return explicit;
  }
  return suggestedSkillStemsForAgent(
    stem,
    availableStems ?? new Set(),
    agentRow?.skills,
    agentRow?.resolvedSkills,
  );
}

/** 任务链各步有效 Skill 并集（步骤显式 ∪ Agent 默认） */
export function skillsUnionFromSteps(
  steps: { agentName?: string; skills?: string[] }[],
  agents: { stem: string; skills?: string[]; resolvedSkills?: string[] }[] = [],
): string[] {
  const set = new Set<string>();
  for (const step of steps) {
    const stem = String(step.agentName ?? "").trim();
    if (!stem) continue;
    for (const s of resolveChainStepSkills(stem, agents, undefined, step.skills)) {
      set.add(s);
    }
  }
  return [...set];
}

/**
 * Agent 推荐 MCP：仅 frontmatter `mcps:`（经可用名单过滤），不写死具体服务名。
 */
export function suggestedMcpIdsForAgent(
  agentStem: string,
  agents: { stem: string; mcps?: string[] }[] = [],
  availableIds?: Set<string>,
): string[] {
  const stem = agentStem.trim();
  if (!stem) return [];
  const agentRow = agents.find((a) => a.stem === stem);
  const raw = (agentRow?.mcps ?? []).map((id) => String(id ?? "").trim()).filter(Boolean);
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const id of raw) {
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (availableIds?.size) {
      const hit = [...availableIds].find((x) => x.toLowerCase() === key);
      if (hit) deduped.push(hit);
    } else {
      deduped.push(id);
    }
  }
  return deduped;
}

export function skillStemToPath(stem: string, source: "user" | "project" = "user"): string {
  const s = stem.trim().replace(/\.md$/i, "");
  if (source === "project") return `.claude/skills/${s}.md`;
  return `~/.claude/skills/${s}.md`;
}
