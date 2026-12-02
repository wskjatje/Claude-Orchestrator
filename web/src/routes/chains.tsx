import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppShell, PageHeader } from "@/components/app-shell";
import {
  Workflow,
  Play,
  Square,
  RefreshCw,
  Save,
  Plus,
  Trash2,
  Search,
  Power,
  X,
  Layers,
  Sparkles,
  RotateCcw,
} from "lucide-react";
import { SkillStemMultiSelect } from "@/components/skill-stem-multi-select";
import { InfoHint } from "@/components/info-hint";
import { RequiredMark } from "@/components/required-mark";
import { cn } from "@/lib/utils";
import { getDesktop } from "@/lib/desktop-api";
import { useDesktopActionGate, useDesktopGate } from "@/hooks/desktop-ready";
import { DesktopGateBanner } from "@/components/desktop-gate-banner";
import { useOrchestrationExecution } from "@/hooks/orchestration-execution";
import type {
  ChainInputField,
  ChainRunPlanStep,
  SavedChainDetail,
  SavedChainSummary,
} from "@/types/desktop";
import {
  normalizeChainInputSchema,
  pickChatTaskFieldKey,
  resolveChainInputs,
  validateChainInputSchema,
} from "@/lib/chain-inputs";
import {
  chainCardStatus,
  chainCategoryLabel,
  type ChainCardStatusTone,
} from "@/lib/chain-card-status";
import {
  applyChainTemplate,
  CHAIN_TEMPLATE_CATEGORY_LABEL,
  CHAIN_TEMPLATE_DEFAULTS,
  CHAIN_TEMPLATE_VAR_LABELS,
  CHAIN_TEMPLATES,
  type ChainTemplate,
  type ChainTemplateVarKey,
} from "@/lib/chain-templates";
import { syncOfficialGenericChains } from "@/lib/sync-official-chains";
import { toast } from "sonner";
import {
  BRIDGE_OFFLINE_BANNER,
  BRIDGE_OFFLINE_TOAST,
  CHAINS_EMPTY_ACTION_HINT,
  CHAINS_INFO_HINT,
  DESKTOP_HYDRATING,
  EMPTY_STATE_OFFLINE,
  MSG_API_NOT_READY,
  PAGE_DESC,
} from "@/lib/ui-copy";
import { AgentStemCombobox } from "@/components/agent-stem-combobox";
import { McpNameMultiSelect } from "@/components/mcp-name-multi-select";
import {
  useClaudeAgentList,
  agentDisplayNameForStem,
  type ClaudeAgentRow,
} from "@/hooks/use-claude-agent-list";
import {
  useClaudeSkillList,
  type ClaudeSkillRow,
  skillDisplayNameForStem,
} from "@/hooks/use-claude-skill-list";
import { useClaudeMcpList, type ClaudeMcpRow } from "@/hooks/use-claude-mcp-list";
import {
  suggestedSkillStemsForAgent,
  suggestedMcpIdsForAgent,
  resolveChainStepSkills,
  skillsUnionFromSteps,
  dedupeSkillStems,
} from "@/lib/agent-skill-defaults";

export const Route = createFileRoute("/chains")({
  head: () => ({ meta: [{ title: "任务链 · Claude Orchestrator" }] }),
  validateSearch: (search: Record<string, unknown>) => ({
    q: typeof search.q === "string" ? search.q : "",
  }),
  component: ChainsPage,
});

type ChainStep = {
  agentName: string;
  taskId: string;
  instruction: string;
  skills: string[];
  mcps: string[];
  depends_on?: string[];
  model?: string | null;
  capability?: ChainRunPlanStep["capability"];
};

type CategoryFilter = "全部" | "单 Agent" | "流水线" | "自定义";

const CATEGORY_FILTERS: CategoryFilter[] = ["全部", "单 Agent", "流水线", "自定义"];

function chainStatusLabelClass(tone: ChainCardStatusTone) {
  return cn("ui-status-label", `ui-status-label--${tone}`);
}

function chainCategoryIcon(category: SavedChainSummary["category"] | ChainTemplate["category"]) {
  if (category === "pipeline") return Layers;
  return Sparkles;
}

/** 统一列表项：预设（内置模板）+ 我的（已保存实例） */
type ChainListEntry =
  | { kind: "preset"; key: string; template: ChainTemplate }
  | { kind: "saved"; key: string; chain: SavedChainSummary };

function emptyStep(): ChainStep {
  return { agentName: "", taskId: "", instruction: "", skills: [], mcps: [] };
}

/** 保存/创建前统一整理运行输入：丢弃全空行，校验字段名，输出规范 schema */
function prepareInputSchema(fields: ChainInputField[]): {
  schema: ChainInputField[];
  error: string | null;
} {
  const draft = fields.filter((f) => f.key.trim() || f.label.trim() || f.default.trim());
  const error = validateChainInputSchema(draft);
  if (error) return { schema: [], error };
  return { schema: normalizeChainInputSchema(draft), error: null };
}

function validSteps(steps: ChainStep[], agents: ClaudeAgentRow[] = []): ChainStep[] {
  return steps
    .map((s) => {
      const agentName = s.agentName.trim();
      const explicitSkills = dedupeSkillStems(s.skills ?? []);
      return {
        agentName,
        taskId: s.taskId.trim(),
        instruction: s.instruction.trim(),
        // 保留步骤显式 skills（含模板自定义）；空则回落 Agent 默认
        skills: resolveChainStepSkills(agentName, agents, undefined, explicitSkills),
        mcps: s.mcps.map((x) => x.trim()).filter(Boolean),
        depends_on: s.depends_on,
      };
    })
    .filter((s) => s.agentName && s.instruction);
}

function normalizeSteps(
  steps: SavedChainDetail["state"]["steps"] | ChainRunPlanStep[] | undefined,
  agents: ClaudeAgentRow[] = [],
): ChainStep[] {
  if (!Array.isArray(steps)) return [];
  return steps.map((s) => {
    const agentName = String(s.agentName ?? "").trim();
    const planSkills = Array.isArray(s.skills)
      ? s.skills.map((x) => String(x ?? "").trim()).filter(Boolean)
      : [];
    const capability = "capability" in s ? s.capability : undefined;
    const model = "model" in s ? (s.model ?? null) : null;
    return {
      agentName,
      taskId: String(s.taskId ?? "").trim(),
      instruction: String(s.instruction ?? "").trim(),
      // 计划步骤保留服务端已解析的 skills；模板编辑仍可回落 Agent 默认
      skills: planSkills.length ? planSkills : resolveChainStepSkills(agentName, agents),
      mcps: Array.isArray(s.mcps) ? s.mcps.map((x) => String(x ?? "").trim()).filter(Boolean) : [],
      depends_on: s.depends_on,
      ...(model != null ? { model } : {}),
      ...(capability ? { capability } : {}),
    };
  });
}

function filterCategory(chain: SavedChainSummary, cat: CategoryFilter): boolean {
  if (cat === "全部") return true;
  if (cat === "单 Agent") return chain.category === "single";
  if (cat === "流水线") return chain.category === "pipeline";
  return chain.category === "custom";
}

function filterTemplateCategory(template: ChainTemplate, cat: CategoryFilter): boolean {
  if (cat === "全部") return true;
  if (cat === "单 Agent") return template.category === "single";
  if (cat === "流水线") return template.category === "pipeline";
  return false;
}

function matchesQuery(text: string, qq: string): boolean {
  return text.toLowerCase().includes(qq);
}

function stepsFromTemplate(
  template: ChainTemplate,
  vars: Record<ChainTemplateVarKey, string>,
  agents: ClaudeAgentRow[] = [],
): ChainStep[] {
  const partial: Partial<Record<ChainTemplateVarKey, string>> = {};
  for (const key of template.vars) partial[key] = vars[key];
  return applyChainTemplate(template, partial).map((s) => ({
    agentName: s.agentName,
    taskId: s.taskId,
    instruction: s.instruction,
    skills: resolveChainStepSkills(s.agentName, agents, undefined, s.skills),
    mcps: s.mcps?.length ? [...s.mcps] : suggestedMcpIdsForAgent(s.agentName, agents),
  }));
}

/** 从某步起（含依赖它的后续步）需要清掉的 taskId */
function collectRerunTaskIds(
  steps: { taskId?: string; depends_on?: string[] }[],
  startTaskId: string,
  onlySelf: boolean,
): Set<string> {
  const start = String(startTaskId || "").trim();
  const ids = new Set<string>(start ? [start] : []);
  if (onlySelf || !start) return ids;
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of steps) {
      const id = String(step.taskId || "").trim();
      if (!id || ids.has(id)) continue;
      const deps = Array.isArray(step.depends_on) ? step.depends_on : [];
      if (deps.some((dep) => ids.has(String(dep || "").trim()))) {
        ids.add(id);
        changed = true;
      }
    }
  }
  return ids;
}

function isWbsWorkspaceChain(chain: SavedChainSummary): boolean {
  return chain.name.startsWith("WBS ·") || /WBS\s*来源：/i.test(chain.description ?? "");
}

function sortSavedChainsForDisplay(
  chains: SavedChainSummary[],
  activeId: string | null,
): SavedChainSummary[] {
  return [...chains].sort((a, b) => {
    if (activeId) {
      if (a.id === activeId) return -1;
      if (b.id === activeId) return 1;
    }
    const aWbs = isWbsWorkspaceChain(a);
    const bWbs = isWbsWorkspaceChain(b);
    if (aWbs !== bWbs) return aWbs ? -1 : 1;
    const at = a.updatedAt ?? a.createdAt ?? "";
    const bt = b.updatedAt ?? b.createdAt ?? "";
    return bt.localeCompare(at);
  });
}

function ChainsPage() {
  const { q: urlQ } = Route.useSearch();
  const gate = useDesktopGate();
  const listApiReady = gate.phase === "ready" && !!getDesktop()?.orchestrationListChains;
  const createApiReady = gate.phase === "ready" && !!getDesktop()?.orchestrationCreateChain;
  const listGate = useDesktopActionGate(listApiReady);
  const createGate = useDesktopActionGate(createApiReady);
  const { agents: agentList } = useClaudeAgentList();
  const { skills: skillList } = useClaudeSkillList();
  const { mcps: mcpList } = useClaudeMcpList();
  const { chainRunning, runOrchestrationChain, stopChainExecution, syncExecutionState } =
    useOrchestrationExecution();

  const [items, setItems] = useState<SavedChainSummary[]>([]);
  const [activeChainId, setActiveChainId] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listErr, setListErr] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<CategoryFilter>("全部");

  const [addOpen, setAddOpen] = useState(false);
  const [addName, setAddName] = useState("");
  const [addDesc, setAddDesc] = useState("");
  const [addSteps, setAddSteps] = useState<ChainStep[]>([emptyStep()]);
  const [addDispatchMode, setAddDispatchMode] = useState<"fixed" | "auto">("fixed");
  const [addCandidates, setAddCandidates] = useState<string[]>([]);
  const [addMaxSteps, setAddMaxSteps] = useState(8);
  const [addSubmitting, setAddSubmitting] = useState(false);

  const [detailId, setDetailId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SavedChainDetail | null>(null);
  const [detailSteps, setDetailSteps] = useState<ChainStep[]>([]);
  const [detailInputs, setDetailInputs] = useState<ChainInputField[]>([]);
  const [detailDispatchMode, setDetailDispatchMode] = useState<"fixed" | "auto">("fixed");
  const [detailCandidates, setDetailCandidates] = useState<string[]>([]);
  const [detailMaxSteps, setDetailMaxSteps] = useState(8);
  const [detailTask, setDetailTask] = useState("");
  const detailTaskSeedRef = useRef<string | null>(null);
  const [detailDirty, setDetailDirty] = useState(false);
  const [detailSaving, setDetailSaving] = useState(false);
  const [runInputsFor, setRunInputsFor] = useState<{
    id: string;
    name: string;
    schema: ChainInputField[];
    initialValues?: Record<string, string>;
    auto?: boolean;
  } | null>(null);
  const [planLoading, setPlanLoading] = useState(false);

  // 固定步骤与自动分发共用同一个「执行任务」入口：未声明字段用通用 task，
  // 单字段链映射到该字段；多必填字段仍走运行输入弹窗。
  const detailInlineTaskKey = useMemo(() => {
    const schema = normalizeChainInputSchema(detailInputs);
    return schema.length ? pickChatTaskFieldKey(schema) : "task";
  }, [detailInputs]);

  const [presetDetailId, setPresetDetailId] = useState<string | null>(null);
  const [presetDetailVars, setPresetDetailVars] = useState({ ...CHAIN_TEMPLATE_DEFAULTS });
  const [presetDetailSteps, setPresetDetailSteps] = useState<ChainStep[]>([emptyStep()]);
  const [presetStepsDirty, setPresetStepsDirty] = useState(false);
  const [presetCreateName, setPresetCreateName] = useState("");
  const [presetCreating, setPresetCreating] = useState(false);

  const reloadList = useCallback(async () => {
    const api = getDesktop();
    if (!api?.orchestrationListChains) {
      setItems([]);
      setActiveChainId(null);
      setListErr(null);
      return;
    }
    setListLoading(true);
    setListErr(null);
    const r = await api.orchestrationListChains();
    setListLoading(false);
    if (!r.ok) {
      setListErr(r.error ?? "无法读取任务链列表");
      return;
    }
    setItems(r.items ?? []);
    setActiveChainId(r.activeChainId ?? null);
  }, []);

  const loadDetail = useCallback(
    async (id: string) => {
      const api = getDesktop();
      if (!api?.orchestrationGetChain) return;
      const r = await api.orchestrationGetChain(id);
      if (!r.ok || !r.chain) {
        toast.error(r.error ?? "无法加载任务链");
        return;
      }
      setDetail(r.chain);
      setDetailSteps(normalizeSteps(r.chain.state?.steps, agentList));
      setDetailInputs(normalizeChainInputSchema(r.chain.state?.inputSchema));
      const dispatch = r.chain.state?.dispatch;
      setDetailDispatchMode(dispatch?.mode === "auto" ? "auto" : "fixed");
      setDetailCandidates(
        Array.isArray(dispatch?.candidateAgents) ? [...dispatch.candidateAgents] : [],
      );
      setDetailMaxSteps(Number(dispatch?.maxSteps) >= 1 ? Number(dispatch?.maxSteps) : 8);
      // 只在打开/切换链时带入上次的「执行任务」，状态刷新不覆盖正在编辑的内容
      if (detailTaskSeedRef.current !== id) {
        const declared = normalizeChainInputSchema(r.chain.state?.inputSchema);
        const taskKey = declared.length ? pickChatTaskFieldKey(declared) : "task";
        setDetailTask(taskKey ? String(r.chain.state?.runInputs?.[taskKey] ?? "") : "");
        detailTaskSeedRef.current = id;
      }
      setDetailDirty(false);
    },
    [agentList],
  );

  useEffect(() => {
    if (!listApiReady) return;
    void syncOfficialGenericChains().then(() => reloadList());
    void syncExecutionState();
  }, [listApiReady, reloadList, syncExecutionState]);

  useEffect(() => {
    if (urlQ.trim()) setQ(urlQ.trim());
  }, [urlQ]);

  useEffect(() => {
    if (!listApiReady) return;
    const api = getDesktop();
    const off = api?.onOrchestrationChainStatus?.(() => {
      void reloadList();
      void syncExecutionState();
      if (detailId) void loadDetail(detailId);
    });
    return () => off?.();
  }, [listApiReady, reloadList, syncExecutionState, detailId, loadDetail]);

  useEffect(() => {
    if (!detailId) {
      setDetail(null);
      setDetailSteps([]);
      setDetailInputs([]);
      setDetailDispatchMode("fixed");
      setDetailCandidates([]);
      setDetailMaxSteps(8);
      setDetailTask("");
      detailTaskSeedRef.current = null;
      setDetailDirty(false);
      setRunInputsFor(null);
      return;
    }
    void loadDetail(detailId);
  }, [detailId, loadDetail]);

  const filteredSaved = useMemo(() => {
    const qq = q.trim().toLowerCase();
    const filtered = items.filter((c) => {
      if (!filterCategory(c, cat)) return false;
      if (!qq) return true;
      return matchesQuery(c.name, qq) || matchesQuery(c.description, qq) || matchesQuery(c.id, qq);
    });
    return sortSavedChainsForDisplay(filtered, activeChainId);
  }, [items, cat, q, activeChainId]);

  const syncedOfficialTemplateIds = useMemo(
    () =>
      new Set(
        items
          .filter((c) => c.official || c.id.startsWith("official-"))
          .map((c) => c.templateId)
          .filter(Boolean) as string[],
      ),
    [items],
  );

  const filteredPresets = useMemo(() => {
    if (cat === "自定义") return [];
    const qq = q.trim().toLowerCase();
    return CHAIN_TEMPLATES.filter((t) => {
      if (syncedOfficialTemplateIds.has(t.id)) return false;
      if (!filterTemplateCategory(t, cat)) return false;
      if (!qq) return true;
      return (
        matchesQuery(t.name, qq) ||
        matchesQuery(t.description, qq) ||
        t.agents.some((a) => matchesQuery(a, qq))
      );
    });
  }, [cat, q, syncedOfficialTemplateIds]);

  const visibleChainCount = useMemo(() => {
    const presetCount = CHAIN_TEMPLATES.filter((t) => !syncedOfficialTemplateIds.has(t.id)).length;
    return items.length + presetCount;
  }, [items.length, syncedOfficialTemplateIds]);

  const unifiedList = useMemo((): ChainListEntry[] => {
    const presets: ChainListEntry[] = filteredPresets.map((t) => ({
      kind: "preset",
      key: `preset:${t.id}`,
      template: t,
    }));
    const saved: ChainListEntry[] = filteredSaved.map((c) => ({
      kind: "saved",
      key: `saved:${c.id}`,
      chain: c,
    }));
    return [...saved, ...presets];
  }, [filteredPresets, filteredSaved]);

  const selectedPreset = useMemo(
    () => CHAIN_TEMPLATES.find((t) => t.id === presetDetailId) ?? null,
    [presetDetailId],
  );

  useEffect(() => {
    if (!selectedPreset || presetStepsDirty) return;
    setPresetDetailSteps(stepsFromTemplate(selectedPreset, presetDetailVars, agentList));
  }, [selectedPreset, presetDetailVars, presetStepsDirty, agentList]);

  const enabledCount = items.filter((c) => c.enabled).length;
  const runningCount = chainRunning && activeChainId ? 1 : 0;

  const toggleEnabled = async (chain: SavedChainSummary, e?: React.MouseEvent) => {
    e?.stopPropagation();
    const api = getDesktop();
    if (!api?.orchestrationToggleChainEnabled) {
      toast.error(BRIDGE_OFFLINE_TOAST);
      return;
    }
    const r = await api.orchestrationToggleChainEnabled({ id: chain.id, enabled: !chain.enabled });
    if (!r.ok) {
      toast.error(r.error ?? "切换失败");
      return;
    }
    await reloadList();
    if (detail?.id === chain.id && r.chain) {
      setDetail(r.chain);
    }
  };

  const openAddModal = () => {
    setAddName("");
    setAddDesc("");
    setAddSteps([emptyStep()]);
    setAddDispatchMode("fixed");
    setAddCandidates([]);
    setAddMaxSteps(8);
    setAddOpen(true);
  };

  const submitAdd = async () => {
    const api = getDesktop();
    if (!api?.orchestrationCreateChain) {
      toast.error(BRIDGE_OFFLINE_TOAST);
      return;
    }
    const name = addName.trim();
    if (!name) {
      toast.warning("请填写任务链名称");
      return;
    }

    const isAuto = addDispatchMode === "auto";
    // 自动分发也可以带流程模板：已搭建的步骤由规划器按输入补全后执行
    const steps = validSteps(addSteps, agentList);
    if (!isAuto && !steps.length) {
      toast.warning("至少添加一步：选好 Agent，并填写本步要做什么");
      return;
    }

    setAddSubmitting(true);
    const r = await api.orchestrationCreateChain({
      name,
      description: addDesc.trim(),
      category: "custom",
      templateId: null,
      state: {
        status: "idle",
        currentIndex: 0,
        steps,
        ...(isAuto
          ? {
              dispatch: {
                mode: "auto" as const,
                candidateAgents: addCandidates,
                maxSteps: addMaxSteps,
              },
            }
          : {}),
      },
    });
    setAddSubmitting(false);

    if (!r.ok || !r.chain) {
      toast.error(r.error ?? "创建失败");
      return;
    }

    toast.success(`已添加任务链「${name}」`);
    setAddOpen(false);
    setAddName("");
    setAddDesc("");
    setAddSteps([emptyStep()]);
    setAddDispatchMode("fixed");
    setAddCandidates([]);
    setAddMaxSteps(8);
    await reloadList();
    setDetailId(r.chain.id);
  };

  const activatePreset = async (template: ChainTemplate, name: string, steps: ChainStep[]) => {
    const api = getDesktop();
    if (!api?.orchestrationCreateChain) {
      toast.error(BRIDGE_OFFLINE_TOAST);
      return;
    }
    const chainName = name.trim() || template.name;
    const valid = validSteps(steps, agentList);
    if (!valid.length) {
      toast.warning("至少添加一步：选好 Agent，并填写本步要做什么");
      return;
    }

    setPresetCreating(true);
    const r = await api.orchestrationCreateChain({
      name: chainName,
      description: template.description,
      category: template.category,
      templateId: template.id,
      state: { status: "idle", currentIndex: 0, steps: valid },
    });
    setPresetCreating(false);

    if (!r.ok || !r.chain) {
      toast.error(r.error ?? "添加失败");
      return;
    }
    toast.success(`已添加任务链「${chainName}」`);
    setPresetDetailId(null);
    setPresetStepsDirty(false);
    await reloadList();
    setDetailId(r.chain.id);
  };

  const openPresetDetail = (template: ChainTemplate) => {
    const vars = { ...CHAIN_TEMPLATE_DEFAULTS };
    setPresetDetailId(template.id);
    setPresetDetailVars(vars);
    setPresetCreateName(template.name);
    setPresetStepsDirty(false);
    setPresetDetailSteps(stepsFromTemplate(template, vars, agentList));
  };

  const regeneratePresetSteps = () => {
    if (!selectedPreset) return;
    setPresetDetailSteps(stepsFromTemplate(selectedPreset, presetDetailVars, agentList));
    setPresetStepsDirty(false);
    toast.info("已按模板信息重新生成步骤");
  };

  const saveDetail = async () => {
    if (!detail) return;
    const api = getDesktop();
    if (!api?.orchestrationUpdateChain) return;
    const isAuto = detailDispatchMode === "auto";
    // 自动分发保留已搭建的流程步骤，作为规划器的固定执行模板
    const steps = validSteps(detailSteps, agentList);
    if (!isAuto && !steps.length) {
      toast.warning("至少保留一步，并填好 Agent 与本步任务");
      return;
    }
    const preparedInputs = prepareInputSchema(detailInputs);
    if (preparedInputs.error) {
      toast.warning(preparedInputs.error);
      return;
    }
    setDetailSaving(true);
    const r = await api.orchestrationUpdateChain({
      id: detail.id,
      name: detail.name,
      description: detail.description,
      state: {
        status: "idle",
        currentIndex: 0,
        steps,
        inputSchema: preparedInputs.schema,
        // 显式提交 fixed 以清除旧的自动分发配置
        dispatch: isAuto
          ? {
              mode: "auto" as const,
              candidateAgents: detailCandidates,
              maxSteps: detailMaxSteps,
            }
          : { mode: "fixed" as const },
      },
    });
    setDetailSaving(false);
    if (!r.ok) {
      toast.error(r.error ?? "保存失败");
      return;
    }
    toast.success("已保存");
    setDetailDirty(false);
    if (r.chain) setDetail(r.chain);
    await reloadList();
  };

  /** 自动分发：让服务端用当前会话模型生成计划，成功后打开预览弹窗 */
  const requestPlan = async (
    id: string,
    name: string,
    inputs: Record<string, string>,
    opts?: { reuseCompleted?: boolean },
  ) => {
    const api = getDesktop();
    if (!api?.orchestrationPlanChainRun || !api.orchestrationActivateChain) {
      toast.error(MSG_API_NOT_READY);
      return;
    }
    const act = await api.orchestrationActivateChain(id);
    if (!act.ok) {
      toast.error(act.error ?? "无法激活任务链");
      return;
    }
    setActiveChainId(id);
    setPlanLoading(true);
    try {
      const r = await api.orchestrationPlanChainRun({
        inputs,
        source: "chains-page",
        ...(opts?.reuseCompleted ? { reuseCompleted: true } : {}),
      });
      if (!r.ok || !r.steps?.length) {
        toast.error(r.error ?? "生成执行计划失败");
        return;
      }
      const { openChainPlanPreview } = await import("@/lib/chain-plan-preview-store");
      openChainPlanPreview({
        chainId: id,
        chainName: name,
        inputs: r.inputs ?? inputs,
        pinnedSessionId: r.pinnedSessionId,
        model: r.model ?? null,
        steps: r.steps,
        warnings: Array.isArray(r.warnings) ? r.warnings.map(String) : [],
        source: "chains-page",
      });
    } catch (e) {
      toast.error(`生成执行计划失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setPlanLoading(false);
      await reloadList();
    }
  };

  const runDetail = async (inputs?: Record<string, string>) => {
    if (!detail) return;
    const api = getDesktop();
    if (!api?.orchestrationActivateChain || !api.orchestrationStartChainRun) {
      toast.error(BRIDGE_OFFLINE_TOAST);
      return;
    }
    if (!detail.enabled) {
      toast.warning("请先启用该任务链");
      return;
    }
    if (detailDirty) {
      toast.warning("请先保存修改");
      return;
    }
    if (chainRunning && activeChainId !== detail.id) {
      toast.warning("另有任务链正在执行，请先停止");
      return;
    }
    // 改造前已在执行的固定链：没有 run plan、也没填新任务时，按原步骤直接续跑，保留检查点
    if (
      !inputs &&
      detailDispatchMode !== "auto" &&
      !(detail.state.plan?.length ?? 0) &&
      !detailTask.trim() &&
      ["paused", "failed", "partial_success"].includes(detail.status) &&
      detail.state.steps.some((step) => step.execution)
    ) {
      const act = await api.orchestrationActivateChain(detail.id);
      if (!act.ok) {
        toast.error(act.error ?? "无法激活任务链");
        return;
      }
      await runOrchestrationChain({ skipConfirm: true, inputs: {}, source: "chains-page" });
      setActiveChainId(detail.id);
      await reloadList();
      return;
    }
    const isAuto = detailDispatchMode === "auto";
    const declaredSchema = normalizeChainInputSchema(detailInputs);
    // 两种模式未声明字段时，运行时都只要求一个「执行任务」输入
    const schema = !declaredSchema.length
      ? [{ key: "task", label: "执行任务", required: true, default: "" }]
      : declaredSchema;
    // 详情页已内联填写执行任务时直接使用，不再弹运行输入框
    let provided = inputs;
    if (!provided && detailInlineTaskKey) {
      const task = detailTask.trim();
      const field = schema.find((item) => item.key === detailInlineTaskKey);
      // 未声明字段时的通用「执行任务」必填；声明字段则按该字段自身的必填设置
      if (!task && (field?.required ?? true)) {
        toast.warning("请先填写执行任务");
        return;
      }
      provided = { [detailInlineTaskKey]: task };
    }
    if (!provided && schema.length) {
      setRunInputsFor({
        id: detail.id,
        name: detail.name,
        schema,
        initialValues: resolveChainInputs(schema, detail.state.runInputs).values,
        auto: isAuto,
      });
      return;
    }
    const resolved = resolveChainInputs(schema, provided ?? {});
    if (!resolved.ok) {
      toast.warning("请先填写任务链运行输入");
      return;
    }
    let planToReuse: ChainRunPlanStep[] | undefined;
    {
      const hasPlan = (detail.state.plan?.length ?? 0) > 0;
      const sameInputs =
        JSON.stringify(resolved.values) === JSON.stringify(detail.state.runInputs ?? {});
      const resumable = ["paused", "failed", "partial_success"].includes(detail.status);
      // 两种模式都先生成计划并逐条确认；暂停/失败后输入没变才复用原计划继续
      const resumeExisting = hasPlan && sameInputs && resumable;
      // 聊天/预览留下的草稿计划：输入一致且尚未开跑 → 打开确认弹窗
      const pendingDraftPlan =
        hasPlan &&
        sameInputs &&
        !resumable &&
        detail.status === "idle" &&
        !(detail.state.plan ?? []).some((step) => step.execution);
      if (pendingDraftPlan) {
        const { openChainPlanPreview } = await import("@/lib/chain-plan-preview-store");
        openChainPlanPreview({
          chainId: detail.id,
          chainName: detail.name,
          inputs: resolved.values,
          model: null,
          steps: (detail.state.plan ?? []) as ChainRunPlanStep[],
          warnings: [],
          source: "chains-page",
        });
        return;
      }
      // 兼容改造前就在执行的固定链：没有 run plan，但步骤里有检查点，直接续跑保留进度
      const resumeLegacyFixed =
        !isAuto &&
        !hasPlan &&
        sameInputs &&
        resumable &&
        detail.state.steps.some((step) => step.execution);
      // 固定链：输入变了但仍有已通过步骤 → 重生计划时按 taskId+Agent 保留检查点，只重跑未完成
      const reuseCompletedOnReplan =
        !isAuto &&
        !sameInputs &&
        resumable &&
        (detail.state.plan ?? detail.state.steps).some(
          (step) => step.execution?.status === "passed",
        );
      if (!resumeExisting && !resumeLegacyFixed) {
        await requestPlan(detail.id, detail.name, resolved.values, {
          reuseCompleted: reuseCompletedOnReplan,
        });
        return;
      }
      if (resumeExisting) {
        // 保留 execution/runRequestId 等检查点，服务端会按原样校验并续跑
        planToReuse = (detail.state.plan ?? []).map((step) => ({
          ...step,
          agentName: step.agentName ?? "",
          instruction: step.instruction ?? "",
        })) as ChainRunPlanStep[];
      }
    }
    const act = await api.orchestrationActivateChain(detail.id);
    if (!act.ok) {
      toast.error(act.error ?? "无法激活任务链");
      return;
    }
    await runOrchestrationChain({
      ...(provided ? { skipConfirm: true } : {}),
      // 弹窗/内联任务确认过就显式传值（可能为空），避免服务端沿用上一轮的旧输入
      ...(provided ? { inputs: provided } : {}),
      // 续跑时显式带上原计划，保留已验收步骤的检查点
      ...(planToReuse ? { plan: planToReuse } : {}),
      source: "chains-page",
    });
    setActiveChainId(detail.id);
    await reloadList();
  };

  const rerunPlanSteps = async (
    detailChain: SavedChainDetail,
    startTaskId: string,
    onlySelf: boolean,
  ) => {
    const api = getDesktop();
    if (!api?.orchestrationActivateChain) {
      toast.error(MSG_API_NOT_READY);
      return;
    }
    const sourceSteps = detailChain.state.plan?.length
      ? detailChain.state.plan
      : detailChain.state.steps;
    if (!sourceSteps?.length) {
      toast.warning("没有可重跑的步骤");
      return;
    }
    const clearIds = collectRerunTaskIds(sourceSteps, startTaskId, onlySelf);
    let acceptanceOnly = false;
    const plan: ChainRunPlanStep[] = sourceSteps.map((step) => {
      const id = String(step.taskId || "").trim();
      const base: ChainRunPlanStep = {
        agentName: step.agentName ?? "",
        taskId: step.taskId,
        instruction: step.instruction ?? "",
        skills: step.skills,
        mcps: step.mcps,
        depends_on: step.depends_on,
      };
      const runRequestId =
        "runRequestId" in step && step.runRequestId ? String(step.runRequestId) : "";
      if (clearIds.has(id)) {
        // 仅重新验收：保留原运行 requestId，进入 acceptance 相位（不重跑写操作）
        if (onlySelf && runRequestId) {
          acceptanceOnly = true;
          return {
            ...base,
            runRequestId,
            execution: {
              status: "failed" as const,
              phase: "acceptance",
              evidence: "用户请求仅重新验收",
              artifacts: step.execution?.artifacts ?? [],
            },
          };
        }
        return base;
      }
      const kept: ChainRunPlanStep = { ...base };
      if (step.execution?.status === "passed" || step.execution?.status === "failed") {
        kept.execution = {
          status: step.execution.status,
          evidence: step.execution.evidence,
          artifacts: step.execution.artifacts,
          ...(step.execution.phase ? { phase: step.execution.phase } : {}),
          ...(step.execution.stopReason ? { stopReason: step.execution.stopReason } : {}),
        };
      }
      if (runRequestId) kept.runRequestId = runRequestId;
      if ("acceptanceRequestId" in step && step.acceptanceRequestId) {
        kept.acceptanceRequestId = String(step.acceptanceRequestId);
      }
      return kept;
    });
    if (onlySelf && !acceptanceOnly) {
      toast.warning("该步没有可复用的原运行记录，已改为整步重跑");
    }
    const act = await api.orchestrationActivateChain(detailChain.id);
    if (!act.ok) {
      toast.error(act.error ?? "无法激活任务链");
      return;
    }
    await runOrchestrationChain({
      skipConfirm: true,
      inputs: detailChain.state.runInputs ?? {},
      plan,
      source: "chains-page",
    });
    setActiveChainId(detailChain.id);
    await reloadList();
    toast.success(
      acceptanceOnly
        ? "已仅重新验收该步"
        : onlySelf
          ? "已从该步重跑"
          : "已从该步重跑（含后续依赖）",
    );
  };

  const deleteDetail = async () => {
    if (!detail) return;
    if (chainRunning && activeChainId === detail.id) {
      toast.warning("请先停止执行");
      return;
    }
    const api = getDesktop();
    if (!api?.orchestrationDeleteChain) return;
    if (!window.confirm(`确定删除任务链「${detail.name}」？`)) return;
    const r = await api.orchestrationDeleteChain(detail.id);
    if (!r.ok) {
      toast.error(r.error ?? "删除失败");
      return;
    }
    toast.success("已删除");
    setDetailId(null);
    await reloadList();
  };

  const resetDetailProgress = async () => {
    if (!detail) return;
    const api = getDesktop();
    if (!api?.orchestrationUpdateChain) return;
    const steps = normalizeSteps(detail.state?.steps, agentList);
    const r = await api.orchestrationUpdateChain({
      id: detail.id,
      state: { status: "idle", currentIndex: 0, steps },
    });
    if (r.ok) {
      toast.info("已重置进度");
      if (r.chain) setDetail(r.chain);
      await reloadList();
    }
  };

  return (
    <AppShell>
      <PageHeader
        title="任务链"
        description={PAGE_DESC.chains}
        actions={
          <>
            <button
              type="button"
              onClick={openAddModal}
              disabled={!createGate.canAct}
              title={!createGate.canAct ? createGate.blockHint : undefined}
              className="btn-gradient-primary inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] font-semibold disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" /> 添加任务链
            </button>
            <button
              type="button"
              onClick={() => void reloadList()}
              disabled={listLoading || !listGate.canAct}
              title={!listGate.canAct ? listGate.blockHint : undefined}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-1.5 text-[12.5px] font-medium hover:bg-secondary disabled:opacity-50"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", listLoading && "animate-spin")} /> 刷新
            </button>
            {CHAINS_INFO_HINT ? <InfoHint side="left">{CHAINS_INFO_HINT}</InfoHint> : null}
          </>
        }
      />

      <DesktopGateBanner offlineCopy={BRIDGE_OFFLINE_BANNER} />

      <div className="px-4 py-5 sm:px-6 lg:px-7">
        <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3">
          <StatCard label="任务链" value={visibleChainCount} />
          <StatCard label="已启用" value={enabledCount} valueClass="text-success" />
          <StatCard
            label="执行中"
            value={runningCount}
            valueClass={runningCount ? "text-info" : "text-muted-foreground"}
          />
        </div>

        {listErr ? <p className="mb-3 text-[12px] text-destructive">{listErr}</p> : null}

        <div className="mb-4 flex flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] max-w-md flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="搜索任务链…"
              className="h-8 w-full rounded-lg border border-border bg-surface pl-9 pr-3 text-[12.5px] outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
            />
          </div>
          <div className="inline-flex flex-wrap gap-1 rounded-lg bg-secondary p-0.5">
            {CATEGORY_FILTERS.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setCat(c)}
                className={cn(
                  "ui-filter-chip",
                  cat === c ? "ui-filter-chip--active" : "ui-filter-chip--idle",
                )}
              >
                {c}
              </button>
            ))}
          </div>
        </div>

        {unifiedList.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border py-16 text-center">
            <Workflow className="mx-auto mb-3 h-10 w-10 text-muted-foreground/40" />
            <p className="text-[13px] font-medium text-foreground">
              {gate.phase === "hydrating" || listLoading
                ? DESKTOP_HYDRATING
                : gate.phase === "offline"
                  ? EMPTY_STATE_OFFLINE
                  : "无匹配的任务链"}
            </p>
            {gate.phase === "ready" ? (
              <p className="mt-1 text-[12px] text-muted-foreground">{CHAINS_EMPTY_ACTION_HINT}</p>
            ) : null}
            {createGate.canAct ? (
              <button
                type="button"
                onClick={openAddModal}
                className="btn-gradient-primary mt-4 inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-[12.5px] font-semibold disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" /> 添加任务链
              </button>
            ) : null}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
            {unifiedList.map((entry) => {
              if (entry.kind === "preset") {
                const t = entry.template;
                const PresetIcon = chainCategoryIcon(t.category);
                return (
                  <button
                    key={entry.key}
                    type="button"
                    onClick={() => openPresetDetail(t)}
                    className="chain-card group border-dashed hover:border-primary/40"
                  >
                    <div className="flex items-start gap-3">
                      <div className="chain-card-icon chain-card-icon--preset">
                        <PresetIcon className="h-4 w-4" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-[12.5px] font-semibold text-foreground">
                            {t.name}
                          </span>
                          <span className="ui-tag ui-tag--neutral">
                            {CHAIN_TEMPLATE_CATEGORY_LABEL[t.category]}
                          </span>
                          <span className="ui-tag ui-tag--info">内置</span>
                        </div>
                        <p className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-muted-foreground">
                          {t.description}
                        </p>
                      </div>
                    </div>
                    <div className="mt-3 flex items-center justify-between border-t border-border pt-2.5 text-[11px]">
                      <span className="text-muted-foreground">{t.steps.length} 步</span>
                      <span className={chainStatusLabelClass("info")}>● 内置 · 点击配置</span>
                    </div>
                  </button>
                );
              }

              const c = entry.chain;
              const SavedIcon = chainCategoryIcon(c.category);
              const isOfficial = Boolean(c.official || c.id.startsWith("official-"));
              const st = chainCardStatus(c, { running: chainRunning, activeChainId });
              const isActive = activeChainId === c.id;
              const isRunningHere = isActive && chainRunning;
              return (
                <div
                  key={entry.key}
                  role="button"
                  tabIndex={0}
                  onClick={() => setDetailId(c.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setDetailId(c.id);
                    }
                  }}
                  className={cn(
                    "chain-card group",
                    !c.enabled && "chain-card--disabled",
                    isActive && !isRunningHere && "chain-card--active",
                    isRunningHere && "chain-card--running",
                  )}
                >
                  <div className="flex items-start gap-3">
                    <div
                      className={cn(
                        "chain-card-icon",
                        c.enabled ? "chain-card-icon--enabled" : "chain-card-icon--disabled",
                      )}
                    >
                      <SavedIcon className="h-4 w-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-[12.5px] font-semibold text-foreground">
                          {c.name}
                        </span>
                        <span className="ui-tag ui-tag--neutral">
                          {chainCategoryLabel(c.category)}
                        </span>
                        <span
                          className={cn("ui-tag", isOfficial ? "ui-tag--info" : "ui-tag--success")}
                        >
                          {isOfficial ? "内置" : "我的"}
                        </span>
                        {c.dispatchMode === "auto" ? (
                          <span className="ui-tag ui-tag--primary">自动分发</span>
                        ) : null}
                        {isActive ? <span className="ui-tag ui-tag--warning">当前链</span> : null}
                      </div>
                      <p className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-muted-foreground">
                        {c.description ||
                          (c.dispatchMode === "auto"
                            ? c.stepCount > 0
                              ? `${c.stepCount} 步 · 按流程分发`
                              : `按输入自动分发 · 最多 ${c.maxSteps ?? 8} 步`
                            : `${c.stepCount} 步 · ${st.progress}`)}
                      </p>
                    </div>
                    <button
                      type="button"
                      aria-label={c.enabled ? "停用" : "启用"}
                      onClick={(e) => void toggleEnabled(c, e)}
                      className={cn(
                        "cursor-pointer rounded-md p-1.5 transition",
                        c.enabled
                          ? "text-success hover:bg-success/10"
                          : "text-muted-foreground hover:bg-secondary",
                      )}
                      title={c.enabled ? "停用" : "启用"}
                    >
                      <Power className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="mt-3 flex items-center justify-between border-t border-border pt-2.5 text-[11px]">
                    <span className="text-muted-foreground">
                      {c.dispatchMode === "auto" && c.stepCount === 0 ? "待生成计划" : st.progress}
                    </span>
                    <span className={chainStatusLabelClass(st.tone)}>{st.label}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {addOpen && (
        <ChainAddDrawer
          name={addName}
          description={addDesc}
          steps={addSteps}
          agents={agentList}
          skills={skillList}
          mcps={mcpList}
          dispatchMode={addDispatchMode}
          candidates={addCandidates}
          maxSteps={addMaxSteps}
          submitting={addSubmitting}
          onNameChange={setAddName}
          onDescChange={setAddDesc}
          onStepsChange={setAddSteps}
          onDispatchModeChange={setAddDispatchMode}
          onCandidatesChange={setAddCandidates}
          onMaxStepsChange={setAddMaxSteps}
          onClose={() => setAddOpen(false)}
          onSubmit={() => void submitAdd()}
        />
      )}

      {selectedPreset && (
        <PresetChainDrawer
          template={selectedPreset}
          agents={agentList}
          skills={skillList}
          mcps={mcpList}
          createName={presetCreateName}
          vars={presetDetailVars}
          steps={presetDetailSteps}
          stepsDirty={presetStepsDirty}
          creating={presetCreating}
          disabled={!createGate.canAct}
          onCreateNameChange={setPresetCreateName}
          onVarsChange={(v) => {
            setPresetDetailVars(v);
          }}
          onStepsChange={(s) => {
            setPresetDetailSteps(s);
            setPresetStepsDirty(true);
          }}
          onRegenerateSteps={regeneratePresetSteps}
          onClose={() => {
            setPresetDetailId(null);
            setPresetStepsDirty(false);
          }}
          onActivate={() =>
            void activatePreset(selectedPreset, presetCreateName, presetDetailSteps)
          }
        />
      )}

      {detail && (
        <ChainDetailDrawer
          chain={detail}
          steps={detailSteps}
          agents={agentList}
          skills={skillList}
          mcps={mcpList}
          dispatchMode={detailDispatchMode}
          candidates={detailCandidates}
          maxSteps={detailMaxSteps}
          taskKey={detailInlineTaskKey}
          taskValue={detailTask}
          onTaskValueChange={setDetailTask}
          dirty={detailDirty}
          saving={detailSaving}
          running={chainRunning && activeChainId === detail.id}
          activeChainId={activeChainId}
          onClose={() => setDetailId(null)}
          onStepsChange={(s) => {
            setDetailSteps(s);
            setDetailDirty(true);
          }}
          onDispatchModeChange={(m) => {
            setDetailDispatchMode(m);
            setDetailDirty(true);
          }}
          onCandidatesChange={(v) => {
            setDetailCandidates(v);
            setDetailDirty(true);
          }}
          onMaxStepsChange={(n) => {
            setDetailMaxSteps(n);
            setDetailDirty(true);
          }}
          onSave={() => void saveDetail()}
          onRun={() => void runDetail()}
          onStop={() => stopChainExecution()}
          onResetProgress={() => void resetDetailProgress()}
          onDelete={() => void deleteDetail()}
          onToggleEnabled={() => void toggleEnabled(detail)}
          onRerunFromStep={(taskId, onlySelf) => void rerunPlanSteps(detail, taskId, onlySelf)}
        />
      )}

      {runInputsFor ? (
        <ChainRunInputsDialog
          chainName={runInputsFor.name}
          schema={runInputsFor.schema}
          initialValues={runInputsFor.initialValues}
          onClose={() => setRunInputsFor(null)}
          onConfirm={(values) => {
            const target = runInputsFor;
            setRunInputsFor(null);
            if (detail?.id !== target.id) return;
            if (target.auto) {
              void requestPlan(target.id, target.name, values);
              return;
            }
            void runDetail(values);
          }}
        />
      ) : null}

      {planLoading ? (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-foreground/25 backdrop-blur-sm">
          <div className="flex items-center gap-2.5 rounded-xl border border-border bg-surface-elevated px-4 py-3 shadow-2xl">
            <RefreshCw className="h-4 w-4 animate-spin text-primary" />
            <div>
              <div className="text-[12.5px] font-semibold">正在生成执行计划…</div>
              <div className="text-[11px] text-muted-foreground">
                使用当前会话所选模型拆分任务；生成后可预览和编辑。
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </AppShell>
  );
}

function StatCard({
  label,
  value,
  valueClass,
}: {
  label: string;
  value: number | string;
  valueClass?: string;
}) {
  return (
    <div className="stat-card">
      <div className="stat-card__label">{label}</div>
      <div className={cn("stat-card__value", valueClass)}>{value}</div>
    </div>
  );
}

function PresetChainDrawer({
  template,
  agents,
  skills,
  mcps,
  createName,
  vars,
  steps,
  stepsDirty,
  creating,
  disabled,
  onCreateNameChange,
  onVarsChange,
  onStepsChange,
  onRegenerateSteps,
  onClose,
  onActivate,
}: {
  template: ChainTemplate;
  agents: ClaudeAgentRow[];
  skills: ClaudeSkillRow[];
  mcps: ClaudeMcpRow[];
  createName: string;
  vars: Record<ChainTemplateVarKey, string>;
  steps: ChainStep[];
  stepsDirty: boolean;
  creating: boolean;
  disabled?: boolean;
  onCreateNameChange: (v: string) => void;
  onVarsChange: (v: Record<ChainTemplateVarKey, string>) => void;
  onStepsChange: (s: ChainStep[]) => void;
  onRegenerateSteps: () => void;
  onClose: () => void;
  onActivate: () => void;
}) {
  const DrawerIcon = chainCategoryIcon(template.category);
  const unionSkills = useMemo(() => skillsUnionFromSteps(steps, agents), [steps, agents]);
  return (
    <div className="fixed inset-0 z-50 flex">
      <div className="flex-1 bg-foreground/25 backdrop-blur-sm" onClick={onClose} />
      <div className="flex w-full max-w-lg flex-col border-l border-border bg-surface-elevated shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
              <DrawerIcon className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-[13px] font-semibold">{template.name}</div>
              <div className="text-[11px] text-muted-foreground">
                {CHAIN_TEMPLATE_CATEGORY_LABEL[template.category]} · 内置
              </div>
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

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          <p className="text-[12.5px] leading-relaxed text-foreground/80">{template.description}</p>

          <div className="rounded-lg border border-border bg-surface px-3 py-2.5">
            <div className="text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground">
              会用到的 Agent
            </div>
            <div className="mt-1.5 flex flex-wrap gap-1">
              {template.agents.map((a) => (
                <span key={a} className="ui-tag ui-tag--primary">
                  {agentDisplayNameForStem(a, agents)}
                </span>
              ))}
            </div>
          </div>

          {unionSkills.length > 0 ? (
            <div className="rounded-lg border border-border bg-surface px-3 py-2.5">
              <div className="text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground">
                关联 Skill（来自各步 Agent 配置）
              </div>
              <div className="mt-1.5 flex flex-wrap gap-1">
                {unionSkills.map((s) => (
                  <span
                    key={s}
                    title={s}
                    className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-foreground/80"
                  >
                    {skillDisplayNameForStem(s, skills)}
                  </span>
                ))}
              </div>
            </div>
          ) : null}

          <div>
            <label className="mb-1 block text-[11px] text-muted-foreground">
              保存到我的任务链（名称） <RequiredMark />
            </label>
            <input
              value={createName}
              onChange={(e) => onCreateNameChange(e.target.value)}
              className="h-9 w-full rounded-lg border border-border bg-surface px-3 text-[12px] outline-none focus:border-primary"
            />
          </div>

          {template.vars.length > 0
            ? template.vars.map((key) => (
                <div key={key}>
                  <label className="mb-1 block text-[11px] text-muted-foreground">
                    {CHAIN_TEMPLATE_VAR_LABELS[key]}
                  </label>
                  <input
                    value={vars[key]}
                    onChange={(e) => onVarsChange({ ...vars, [key]: e.target.value })}
                    className="h-9 w-full rounded-lg border border-border bg-surface px-3 text-[12px] outline-none focus:border-primary"
                  />
                </div>
              ))
            : null}

          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="text-[12px] font-medium">
                步骤 <RequiredMark />
              </div>
              {stepsDirty ? (
                <button
                  type="button"
                  onClick={onRegenerateSteps}
                  className="text-[11px] text-primary hover:underline"
                >
                  重新套用模板
                </button>
              ) : null}
            </div>
            <p className="mb-2 text-[11px] text-muted-foreground">
              可先填项目信息自动生成步骤，也可直接编辑。
            </p>
            <ChainStepsEditor
              steps={steps}
              agents={agents}
              skills={skills}
              mcps={mcps}
              onStepsChange={onStepsChange}
            />
          </div>
        </div>

        <div className="flex gap-2 border-t border-border px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-border px-3 py-2 text-[12.5px] hover:bg-secondary"
          >
            取消
          </button>
          <button
            type="button"
            disabled={disabled || creating}
            onClick={onActivate}
            className="btn-gradient-primary inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-[12.5px] font-semibold disabled:opacity-40"
          >
            <Plus className="h-3.5 w-3.5" /> {creating ? "添加中…" : "添加到我的任务链"}
          </button>
        </div>
      </div>
    </div>
  );
}

function ChainStepsEditor({
  steps,
  agents,
  skills,
  mcps,
  onStepsChange,
  disabled = false,
  completedIds,
  activeTaskId,
  running = false,
  showProgress = false,
}: {
  steps: ChainStep[];
  agents: ClaudeAgentRow[];
  skills: ClaudeSkillRow[];
  mcps: ClaudeMcpRow[];
  onStepsChange: (s: ChainStep[]) => void;
  disabled?: boolean;
  completedIds?: Set<string>;
  activeTaskId?: string;
  running?: boolean;
  showProgress?: boolean;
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
        const agentRow = agents.find((a) => a.stem === step.agentName);
        const stepSkills = step.agentName
          ? resolveChainStepSkills(step.agentName, agents, availableSkillStems, step.skills)
          : [];
        const suggestedMcps = step.agentName
          ? suggestedMcpIdsForAgent(step.agentName, agents, availableMcpIds)
          : [];
        const isDone = showProgress && completedIds?.has(step.taskId);
        const isCurrent = showProgress && step.taskId === activeTaskId;
        return (
          <div
            key={i}
            className={cn(
              "rounded-lg border p-3 space-y-2",
              showProgress && running && isCurrent
                ? "border-success/40 bg-success/5"
                : isDone
                  ? "border-primary/20 opacity-90"
                  : "border-border",
            )}
          >
            <div className="flex items-center justify-between">
              <span className="font-mono text-[11px] text-muted-foreground">
                步骤 {i + 1}
                {showProgress
                  ? isDone
                    ? " · 已完成"
                    : isCurrent
                      ? running
                        ? " · 执行中"
                        : " · 下一待执行"
                      : ""
                  : null}
              </span>
              <button
                type="button"
                disabled={disabled || steps.length <= 1}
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
                  disabled={disabled}
                  placeholder="选择或搜索 Agent"
                  onChange={(stem) =>
                    onStepsChange(
                      steps.map((x, j) => {
                        if (j !== i) return x;
                        const agentRow = agents.find((a) => a.stem === stem);
                        const nextSkills = suggestedSkillStemsForAgent(
                          stem,
                          availableSkillStems,
                          agentRow?.skills,
                          agentRow?.resolvedSkills,
                        );
                        const nextMcps = suggestedMcpIdsForAgent(stem, agents, availableMcpIds);
                        return {
                          ...x,
                          agentName: stem,
                          skills: nextSkills,
                          mcps: x.mcps.length ? x.mcps : nextMcps,
                        };
                      }),
                    )
                  }
                />
              </div>
              <input
                value={step.taskId}
                disabled={disabled}
                onChange={(e) =>
                  onStepsChange(
                    steps.map((x, j) => (j === i ? { ...x, taskId: e.target.value } : x)),
                  )
                }
                placeholder="任务编号（可选，如 第1步）"
                className="h-8 rounded-md border border-border bg-background px-2 font-mono text-[12px] outline-none focus:border-primary disabled:opacity-50"
              />
            </div>
            <div>
              <div className="mb-1 text-[11px] font-medium text-foreground/80">关联 Skill</div>
              <SkillStemMultiSelect
                value={stepSkills}
                skills={skills}
                disabled={disabled || !step.agentName}
                placeholder={step.agentName ? "选择或搜索 Skill" : "请先选择 Agent"}
                onChange={(stems) =>
                  onStepsChange(
                    steps.map((x, j) => (j === i ? { ...x, skills: dedupeSkillStems(stems) } : x)),
                  )
                }
              />
            </div>
            <div className="space-y-1">
              <McpNameMultiSelect
                value={step.mcps}
                mcps={mcps}
                disabled={disabled}
                placeholder="关联 MCP（可选）"
                onChange={(names) =>
                  onStepsChange(steps.map((x, j) => (j === i ? { ...x, mcps: names } : x)))
                }
              />
              {suggestedMcps.length && !step.mcps.length ? (
                <button
                  type="button"
                  disabled={disabled}
                  className="text-[10.5px] text-primary hover:underline disabled:opacity-40"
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
              disabled={disabled}
              onChange={(e) =>
                onStepsChange(
                  steps.map((x, j) => (j === i ? { ...x, instruction: e.target.value } : x)),
                )
              }
              rows={3}
              placeholder="本步要做什么（必填，尽量写清楚）"
              className="w-full resize-y rounded-md border border-border bg-background p-2 text-[12px] outline-none focus:border-primary disabled:opacity-50"
            />
          </div>
        );
      })}
      <button
        type="button"
        disabled={disabled}
        onClick={() => onStepsChange([...steps, emptyStep()])}
        className="inline-flex w-full items-center justify-center gap-1 rounded-lg border border-dashed border-border py-2 text-[12px] text-muted-foreground hover:border-primary/40 disabled:opacity-40"
      >
        <Plus className="h-3.5 w-3.5" /> 添加步骤
      </button>
    </div>
  );
}

function ChainAddDrawer({
  name,
  description,
  steps,
  agents,
  skills,
  mcps,
  dispatchMode,
  candidates,
  maxSteps,
  submitting,
  onNameChange,
  onDescChange,
  onStepsChange,
  onDispatchModeChange,
  onCandidatesChange,
  onMaxStepsChange,
  onClose,
  onSubmit,
}: {
  name: string;
  description: string;
  steps: ChainStep[];
  agents: ClaudeAgentRow[];
  skills: ClaudeSkillRow[];
  mcps: ClaudeMcpRow[];
  dispatchMode: "fixed" | "auto";
  candidates: string[];
  maxSteps: number;
  submitting: boolean;
  onNameChange: (v: string) => void;
  onDescChange: (v: string) => void;
  onStepsChange: (s: ChainStep[]) => void;
  onDispatchModeChange: (mode: "fixed" | "auto") => void;
  onCandidatesChange: (v: string[]) => void;
  onMaxStepsChange: (n: number) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const isAuto = dispatchMode === "auto";
  return (
    <div className="fixed inset-0 z-50 flex">
      <div className="flex-1 bg-foreground/25 backdrop-blur-sm" onClick={onClose} />
      <div className="flex w-full max-w-lg flex-col border-l border-border bg-surface-elevated shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
              <Plus className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-[13px] font-semibold">添加任务链</div>
              <div className="text-[11px] text-muted-foreground">自定义步骤 · 空白链</div>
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

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          <div>
            <label className="mb-1 block text-[11px] text-muted-foreground">
              名称 <RequiredMark />
            </label>
            <input
              value={name}
              onChange={(e) => onNameChange(e.target.value)}
              placeholder="给这条任务链起个名字，例如：会员登录交付"
              className="h-9 w-full rounded-lg border border-border bg-surface px-3 text-[12px] outline-none focus:border-primary"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-muted-foreground">描述</label>
            <textarea
              value={description}
              onChange={(e) => onDescChange(e.target.value)}
              rows={2}
              placeholder="简单说明这条链是干什么的（可不填）"
              className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-[12px] outline-none focus:border-primary"
            />
          </div>
          <div>
            <div className="mb-2 text-[12px] font-medium">执行方式</div>
            <DispatchModePicker mode={dispatchMode} onChange={onDispatchModeChange} />
            <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
              {isAuto
                ? "执行时填写「执行任务」；已搭建的流程步骤按顺序分发给对应 Agent，未搭建流程时由候选 Agent 自动编排。计划会先逐条确认再执行。"
                : "执行时填写「执行任务」，系统会把任务带入下面的固定步骤，逐条确认后再按顺序调用对应 Agent。"}
            </p>
          </div>
          {isAuto ? (
            <div className="space-y-3 rounded-lg border border-border bg-surface px-3 py-3">
              <div>
                <div className="mb-1.5 text-[12px] font-medium">候选 Agent</div>
                <AgentCandidatesPicker
                  value={candidates}
                  agents={agents}
                  onChange={onCandidatesChange}
                />
                <p className="mt-1 text-[11px] text-muted-foreground">
                  仅在未配置流程步骤时参与自动编排；已配置流程时按流程里的 Agent 执行。
                </p>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-muted-foreground">
                  最多步骤数（无流程时）
                </label>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={maxSteps}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    onMaxStepsChange(
                      Number.isFinite(n) ? Math.min(20, Math.max(1, Math.floor(n))) : 8,
                    );
                  }}
                  className="h-9 w-28 rounded-lg border border-border bg-background px-3 text-[12px] outline-none focus:border-primary"
                />
              </div>
            </div>
          ) : null}
          <div>
            <div className="mb-2 text-[12px] font-medium">
              {isAuto ? "流程步骤（可选）" : "流程步骤"} {isAuto ? null : <RequiredMark />}
            </div>
            <p className="mb-2 text-[11px] leading-relaxed text-muted-foreground">
              {isAuto
                ? "已搭建的步骤会按顺序固定执行，规划器只根据执行任务补全每一步的内容；留空则由候选 Agent 自动编排。"
                : "每一步：选 Agent（Skill 自动带入）、选 MCP（可选）、写任务说明。执行时会把本次任务合并进这些步骤。"}
            </p>
            <ChainStepsEditor
              steps={steps}
              agents={agents}
              skills={skills}
              mcps={mcps}
              onStepsChange={onStepsChange}
            />
          </div>
        </div>

        <div className="flex gap-2 border-t border-border px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-border px-3 py-2 text-[12.5px] hover:bg-secondary"
          >
            取消
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={onSubmit}
            className="btn-gradient-primary inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-[12.5px] font-semibold disabled:opacity-40"
          >
            <Plus className="h-3.5 w-3.5" /> {submitting ? "创建中…" : "创建"}
          </button>
        </div>
      </div>
    </div>
  );
}

function ChainDetailDrawer({
  chain,
  steps,
  agents,
  skills,
  mcps,
  dispatchMode,
  candidates,
  maxSteps,
  taskKey,
  taskValue,
  onTaskValueChange,
  dirty,
  saving,
  running,
  activeChainId,
  onClose,
  onStepsChange,
  onDispatchModeChange,
  onCandidatesChange,
  onMaxStepsChange,
  onSave,
  onRun,
  onStop,
  onResetProgress,
  onDelete,
  onToggleEnabled,
  onRerunFromStep,
}: {
  chain: SavedChainDetail;
  steps: ChainStep[];
  agents: ClaudeAgentRow[];
  skills: ClaudeSkillRow[];
  mcps: ClaudeMcpRow[];
  dispatchMode: "fixed" | "auto";
  candidates: string[];
  maxSteps: number;
  /** 固定/自动分发链内联「执行任务」映射的字段键；null 表示不显示内联输入 */
  taskKey: string | null;
  taskValue: string;
  onTaskValueChange: (v: string) => void;
  dirty: boolean;
  saving: boolean;
  running: boolean;
  activeChainId: string | null;
  onClose: () => void;
  onStepsChange: (s: ChainStep[]) => void;
  onDispatchModeChange: (mode: "fixed" | "auto") => void;
  onCandidatesChange: (v: string[]) => void;
  onMaxStepsChange: (n: number) => void;
  onSave: () => void;
  onRun: () => void;
  onStop: () => void;
  onResetProgress: () => void;
  onDelete: () => void;
  onToggleEnabled: () => void;
  onRerunFromStep: (taskId: string, onlySelf: boolean) => void;
}) {
  const st = chainCardStatus(chain, { running, activeChainId });
  const isAuto = dispatchMode === "auto";
  // 两种模式的进度都优先来自本次 run 确认过的计划，没有计划时退回流程步骤
  const runSteps = chain.state.plan?.length ? chain.state.plan : chain.state.steps;
  const completedIds = new Set(
    runSteps.flatMap((step) =>
      step.taskId && step.execution?.status === "passed" ? [step.taskId] : [],
    ),
  );
  const activeTaskId = runSteps.find(
    (step) =>
      step.taskId &&
      !completedIds.has(step.taskId) &&
      (step.depends_on ?? []).every((id) => completedIds.has(id)),
  )?.taskId;

  return (
    <div className="fixed inset-0 z-50 flex">
      <div className="flex-1 bg-foreground/25 backdrop-blur-sm" onClick={onClose} />
      <div className="flex w-full max-w-lg flex-col border-l border-border bg-surface-elevated shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
              <Workflow className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-[13px] font-semibold">{chain.name}</div>
              <div className="text-[11px] text-muted-foreground">
                {chainCategoryLabel(chain.category)} · {isAuto ? "自动分发" : st.progress}
                {isAuto && (steps.length > 0 || (chain.state.plan?.length ?? 0) > 0)
                  ? ` · ${st.progress}`
                  : ""}
              </div>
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

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {taskKey ? (
            <div className="space-y-1.5 rounded-lg border border-primary/30 bg-primary-soft/40 px-3 py-3">
              <div className="flex items-center justify-between gap-2">
                <div className="text-[12px] font-medium">执行任务</div>
                <span className="text-[10.5px] text-muted-foreground">
                  {isAuto ? "按流程分发给各 Agent" : "按固定流程逐个确认"}
                </span>
              </div>
              <textarea
                rows={3}
                value={taskValue}
                disabled={running}
                placeholder="描述这次要完成的工作，例如：评审登录流程并给出改进建议…"
                onChange={(e) => onTaskValueChange(e.target.value)}
                className="w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-[12.5px] leading-relaxed outline-none focus:border-primary disabled:opacity-50"
              />
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {isAuto
                  ? "点击「后台执行」后，规划器会按已搭建的流程补全每步任务与操作范围，逐条确认后再调用 Agent。"
                  : "点击「后台执行」后，系统会把本次任务带入每一步，生成可确认的任务与操作范围，逐条确认后再调用 Agent。"}
              </p>
            </div>
          ) : null}

          {chain.description ? (
            <p className="text-[12.5px] leading-relaxed text-foreground/80">{chain.description}</p>
          ) : null}

          <div className="grid grid-cols-2 gap-2.5">
            <div className="rounded-lg border border-border bg-surface px-3 py-2.5">
              <div className="text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground">
                执行状态
              </div>
              <div
                className={cn("mt-0.5 text-[13px] font-semibold", chainStatusLabelClass(st.tone))}
              >
                {st.label.replace(/^●\s*/, "")}
              </div>
            </div>
            <div className="rounded-lg border border-border bg-surface px-3 py-2.5">
              <div className="text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground">
                进度
              </div>
              <div className="mt-0.5 text-[13px] font-semibold tabular-nums">{st.progress}</div>
            </div>
          </div>

          <div className="space-y-2">
            <div className="text-[12px] font-medium">执行方式</div>
            <DispatchModePicker
              mode={dispatchMode}
              disabled={running}
              onChange={onDispatchModeChange}
            />
            {isAuto ? (
              <div className="space-y-3 rounded-lg border border-border bg-surface px-3 py-3">
                <div>
                  <div className="mb-1.5 text-[11px] text-muted-foreground">候选 Agent</div>
                  <AgentCandidatesPicker
                    value={candidates}
                    agents={agents}
                    disabled={running}
                    onChange={onCandidatesChange}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-muted-foreground">
                    最多步骤数（无流程时）
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    value={maxSteps}
                    disabled={running}
                    onChange={(e) => {
                      const n = Number(e.target.value);
                      onMaxStepsChange(
                        Number.isFinite(n) ? Math.min(20, Math.max(1, Math.floor(n))) : 8,
                      );
                    }}
                    className="h-9 w-28 rounded-lg border border-border bg-background px-3 text-[12px] outline-none focus:border-primary disabled:opacity-50"
                  />
                </div>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  每次执行前填写「执行任务」；已搭建的流程步骤按顺序固定分发，规划器只按任务补全每步内容；未搭建流程时由候选
                  Agent 自动编排。计划会先预览，确认后才调用 Agent。
                </p>
              </div>
            ) : (
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                固定流程：执行时填写「执行任务」，系统会带入每一步并生成计划，逐条确认后再按顺序调用对应
                Agent。
              </p>
            )}
          </div>

          <div className="space-y-2">
            <div className="text-[12px] font-medium">
              {isAuto ? "流程步骤（模板）" : "流程步骤"}
            </div>
            {isAuto ? (
              <p className="text-[11px] text-muted-foreground">
                已搭建的步骤会按顺序固定分发，规划器只按执行任务补全每步内容；留空则由候选 Agent
                自动编排。
              </p>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                Agent、顺序和依赖保持不变；执行时只把本次任务合并进每一步，再逐条确认后执行。
              </p>
            )}
            <ChainStepsEditor
              steps={steps}
              agents={agents}
              skills={skills}
              mcps={mcps}
              onStepsChange={onStepsChange}
              disabled={running}
              completedIds={completedIds}
              activeTaskId={activeTaskId}
              running={running}
              showProgress
            />
            {!isAuto && chain.state.steps.some((step) => step.execution) ? (
              <ul className="space-y-1 text-[12px] text-muted-foreground">
                {chain.state.steps
                  .filter((step) => step.execution)
                  .map((step) => (
                    <li key={step.taskId}>
                      {step.taskId} · {step.execution?.status === "passed" ? "已验收" : "未通过"} ·{" "}
                      {step.execution?.evidence}
                      {step.execution?.artifacts.length
                        ? ` · 产物：${step.execution.artifacts.join("、")}`
                        : ""}
                    </li>
                  ))}
              </ul>
            ) : null}
          </div>
          {chain.state.plan?.length ? (
            <div className="space-y-2">
              <div className="text-[12px] font-medium">本次执行计划（只读）</div>
              <ul className="space-y-1.5 text-[12px]">
                {runSteps.map((step) => {
                  const canRerun =
                    !running &&
                    !dirty &&
                    Boolean(step.taskId) &&
                    Boolean(step.execution) &&
                    ["paused", "failed", "partial_success", "completed"].includes(chain.status);
                  return (
                    <li key={step.taskId} className="rounded-lg border border-border px-3 py-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {step.taskId} · {step.agentName}
                        </span>
                        <span className="text-[10.5px] text-muted-foreground">
                          {step.execution?.status === "passed"
                            ? "已验收"
                            : step.execution?.status === "failed"
                              ? "未通过"
                              : "待执行"}
                        </span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-muted-foreground">{step.instruction}</p>
                      {step.execution?.evidence ? (
                        <p className="mt-1 text-[11px] text-muted-foreground">
                          {step.execution.evidence}
                        </p>
                      ) : null}
                      {canRerun ? (
                        <div className="mt-2 flex flex-wrap gap-2">
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[10.5px] text-muted-foreground hover:bg-secondary"
                            onClick={() => onRerunFromStep(String(step.taskId), false)}
                          >
                            <RotateCcw className="h-3 w-3" /> 从该步重跑
                          </button>
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[10.5px] text-muted-foreground hover:bg-secondary"
                            onClick={() => onRerunFromStep(String(step.taskId), true)}
                          >
                            仅重新验收
                          </button>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          <ChainRunHistoryPanel chainId={chain.id} refreshKey={chain.status} />
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-border px-5 py-3">
          {running ? (
            <button
              type="button"
              onClick={onStop}
              className="btn-row border-destructive/40 text-destructive"
            >
              <Square className="h-3 w-3" /> 停止
            </button>
          ) : (
            <button
              type="button"
              disabled={!chain.enabled || dirty}
              onClick={onRun}
              className="btn-gradient-primary inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-[12.5px] font-semibold disabled:opacity-40"
            >
              <Play className="h-3.5 w-3.5" />{" "}
              {["paused", "failed", "partial_success"].includes(chain.status)
                ? "继续执行"
                : "后台执行"}
            </button>
          )}
          <button type="button" disabled={saving || !dirty} onClick={onSave} className="btn-row">
            <Save className="h-3.5 w-3.5" /> {saving ? "保存中" : "保存"}
          </button>
          <button
            type="button"
            disabled={running}
            onClick={onResetProgress}
            className="btn-row text-[12px]"
          >
            重置进度
          </button>
          <button type="button" onClick={onToggleEnabled} className="btn-row text-[12px]">
            <Power className="h-3 w-3" /> {chain.enabled ? "停用" : "启用"}
          </button>
          <button
            type="button"
            disabled={running}
            onClick={onDelete}
            className="btn-row text-destructive text-[12px]"
          >
            <Trash2 className="h-3 w-3" /> 删除
          </button>
        </div>
      </div>
    </div>
  );
}

function chainRunStatusLabel(status: string): string {
  switch (status) {
    case "completed":
      return "全部完成";
    case "partial_success":
      return "部分完成";
    case "paused":
      return "已暂停";
    case "failed":
      return "失败";
    default:
      return status || "结束";
  }
}

function formatChainRunTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", { hour12: false });
}

function ChainRunHistoryPanel({ chainId, refreshKey }: { chainId: string; refreshKey: string }) {
  const [items, setItems] = useState<
    Array<{
      runId: string;
      endedAt: string | null;
      status: string;
      stepCount: number;
      passedCount: number;
      failedCount: number;
    }>
  >([]);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detailLines, setDetailLines] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    const api = getDesktop();
    if (!api?.orchestrationListChainRuns) {
      setItems([]);
      return;
    }
    void api.orchestrationListChainRuns({ chainId, limit: 8 }).then((r) => {
      if (cancelled) return;
      setItems(r.ok && Array.isArray(r.items) ? r.items : []);
    });
    return () => {
      cancelled = true;
    };
  }, [chainId, refreshKey]);

  const openRun = async (runId: string) => {
    if (expandedId === runId) {
      setExpandedId(null);
      setDetailLines([]);
      return;
    }
    const api = getDesktop();
    if (!api?.orchestrationGetChainRun) return;
    const r = await api.orchestrationGetChainRun({ chainId, runId });
    if (!r.ok || !r.run) {
      setExpandedId(runId);
      setDetailLines([r.error || "无法读取运行记录"]);
      return;
    }
    const lines: string[] = [];
    for (const step of r.run.steps || []) {
      const label =
        step.status === "passed"
          ? "通过"
          : step.status === "failed"
            ? "失败"
            : String(step.status || "未执行");
      lines.push(
        `${label} · ${step.agentName || "?"}${step.taskId ? ` · ${step.taskId}` : ""}${
          step.model ? ` · ${step.model}` : ""
        }`,
      );
      if (step.status === "failed" && step.error)
        lines.push(`  ${String(step.error).slice(0, 180)}`);
      if (step.artifacts?.length) lines.push(`  产物：${step.artifacts.slice(0, 4).join("、")}`);
    }
    setExpandedId(runId);
    setDetailLines(lines);
  };

  if (!items.length) return null;

  return (
    <div className="space-y-2">
      <div className="text-[12px] font-medium">运行历史</div>
      <ul className="space-y-1.5">
        {items.map((item) => (
          <li key={item.runId} className="rounded-lg border border-border px-3 py-2 text-[12px]">
            <button
              type="button"
              className="flex w-full items-center justify-between gap-2 text-left"
              onClick={() => void openRun(item.runId)}
            >
              <span className="min-w-0 truncate text-muted-foreground">
                {formatChainRunTime(item.endedAt)} · {chainRunStatusLabel(item.status)}
              </span>
              <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">
                {item.passedCount}/{item.stepCount}
                {item.failedCount ? ` · 失败 ${item.failedCount}` : ""}
              </span>
            </button>
            {expandedId === item.runId && detailLines.length ? (
              <ul className="mt-2 space-y-0.5 border-t border-border pt-2 text-[11px] text-muted-foreground">
                {detailLines.map((line, index) => (
                  <li key={`${item.runId}-${index}`} className="whitespace-pre-wrap">
                    {line}
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function DispatchModePicker({
  mode,
  disabled = false,
  onChange,
}: {
  mode: "fixed" | "auto";
  disabled?: boolean;
  onChange: (mode: "fixed" | "auto") => void;
}) {
  const options: { value: "fixed" | "auto"; label: string }[] = [
    { value: "fixed", label: "固定步骤" },
    { value: "auto", label: "按输入自动分发" },
  ];
  return (
    <div className="inline-flex rounded-lg bg-secondary p-0.5">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          disabled={disabled}
          onClick={() => onChange(option.value)}
          className={cn(
            "ui-filter-chip",
            mode === option.value ? "ui-filter-chip--active" : "ui-filter-chip--idle",
            disabled && "opacity-50",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function AgentCandidatesPicker({
  value,
  agents,
  disabled = false,
  onChange,
}: {
  value: string[];
  agents: ClaudeAgentRow[];
  disabled?: boolean;
  onChange: (value: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const selected = useMemo(() => new Set(value), [value]);
  const q = query.trim().toLowerCase();
  const list = useMemo(
    () =>
      agents
        .filter(
          (agent) =>
            !q ||
            agent.displayName.toLowerCase().includes(q) ||
            agent.stem.toLowerCase().includes(q) ||
            agent.description.toLowerCase().includes(q),
        )
        .slice()
        .sort((a, b) => {
          const ae = a.enabled === false ? 1 : 0;
          const be = b.enabled === false ? 1 : 0;
          return ae - be || a.displayName.localeCompare(b.displayName, "zh-CN");
        }),
    [agents, q],
  );

  const toggle = (stem: string) => {
    if (disabled) return;
    onChange(selected.has(stem) ? value.filter((x) => x !== stem) : [...value, stem]);
  };

  return (
    <div className="overflow-hidden rounded-lg border border-border">
      <div className="border-b border-border px-2.5 py-1.5">
        <input
          value={query}
          disabled={disabled}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索 Agent…"
          className="h-7 w-full bg-transparent text-[12px] outline-none disabled:opacity-50"
        />
      </div>
      <div className="max-h-40 overflow-y-auto p-1">
        {list.length ? (
          list.map((agent) => {
            const disabledAgent = agent.enabled === false;
            return (
              <label
                key={agent.stem}
                className={cn(
                  "flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-[12px] hover:bg-secondary",
                  disabledAgent && "cursor-not-allowed opacity-50",
                )}
              >
                <input
                  type="checkbox"
                  checked={selected.has(agent.stem)}
                  disabled={disabled || disabledAgent}
                  onChange={() => toggle(agent.stem)}
                />
                <span className="truncate">{agent.displayName}</span>
                <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">
                  {agent.stem}
                </span>
              </label>
            );
          })
        ) : (
          <p className="px-2 py-2 text-[11.5px] text-muted-foreground">没有匹配的 Agent</p>
        )}
      </div>
      <div className="border-t border-border px-2.5 py-1.5 text-[10.5px] text-muted-foreground">
        已选 {value.length} 个；不选表示所有已启用 Agent 都可参与分发。
      </div>
    </div>
  );
}

function ChainRunInputsDialog({
  chainName,
  schema,
  initialValues,
  onClose,
  onConfirm,
}: {
  chainName: string;
  schema: ChainInputField[];
  initialValues?: Record<string, string>;
  onClose: () => void;
  onConfirm: (values: Record<string, string>) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() => {
    const resolved = resolveChainInputs(schema, initialValues);
    return Object.fromEntries(
      schema.map((field) => [field.key, resolved.values[field.key] ?? field.default]),
    );
  });
  const [error, setError] = useState("");

  const submit = () => {
    const resolved = resolveChainInputs(schema, values);
    if (!resolved.ok) {
      const labels = schema
        .filter((field) => resolved.missing.includes(field.key))
        .map((field) => field.label);
      setError(`请填写：${labels.join("、")}`);
      return;
    }
    onConfirm(resolved.values);
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-foreground/30 backdrop-blur-sm" onClick={onClose} />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="relative flex max-h-[85vh] w-full max-w-md flex-col rounded-xl border border-border bg-surface-elevated shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="min-w-0">
            <div className="truncate text-[13px] font-semibold">执行前填写运行输入</div>
            <div className="truncate text-[11px] text-muted-foreground">{chainName}</div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1.5 text-muted-foreground hover:bg-secondary"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3">
          {schema.map((field) => (
            <div key={field.key}>
              <label className="mb-1 block text-[11px] text-muted-foreground">
                {field.label}
                {field.required ? <RequiredMark /> : null}
                <span className="ml-1 font-mono text-[10px]">({field.key})</span>
              </label>
              <textarea
                value={values[field.key] ?? ""}
                onChange={(e) => {
                  setValues((prev) => ({ ...prev, [field.key]: e.target.value }));
                  setError("");
                }}
                rows={2}
                className="w-full resize-y rounded-lg border border-border bg-background px-2.5 py-2 text-[12px] outline-none focus:border-primary"
              />
            </div>
          ))}
          {error ? <p className="text-[11px] text-destructive">{error}</p> : null}
        </div>

        <div className="flex gap-2 border-t border-border px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-border px-3 py-2 text-[12.5px] hover:bg-secondary"
          >
            取消
          </button>
          <button
            type="submit"
            className="btn-gradient-primary inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-[12.5px] font-semibold"
          >
            <Play className="h-3.5 w-3.5" /> 开始执行
          </button>
        </div>
      </form>
    </div>
  );
}
