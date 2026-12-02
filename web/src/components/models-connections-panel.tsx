import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Circle, Cloud, Cpu, Pencil, Plus, RefreshCw, Trash2, Zap } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { useDesktopActionGate, useDesktopReady, useHasDesktop } from "@/hooks/desktop-ready";
import { getDesktop } from "@/lib/desktop-api";
import {
  AUTO_MODEL_ID,
  chatSettingsPreservePayload,
  isAutoModelSelection,
  isEmbeddingModelId,
} from "@/lib/model-catalog";
import { formatFetchModelsError, normalizeRpcErrorMessage } from "@/lib/bridge-connection-error";
import { BRIDGE_OFFLINE_TOAST, DESKTOP_HYDRATING } from "@/lib/ui-copy";
import { PricingManagerDrawer } from "./models-connections-pricing-drawer";
import {
  CloudProviderDrawer,
  LocalModelDrawer,
  type CloudForm,
  type LocalTestState,
} from "./models-connections-drawers";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { getCachedModelCapability, rememberModelCapability } from "@/lib/model-capability-cache";
import { nextLocalContextOverride } from "@/lib/local-context-override";

/** 本地模型能力短标签；点击可写入显式覆盖（tools/vision/窗） */
function LocalCapTags({ modelId }: { modelId: string }) {
  const [, bump] = useState(0);
  const caps = getCachedModelCapability(modelId);
  const tools = caps?.tools === true;
  const vision = caps?.vision === true;
  const unknown = !caps || (caps.tools == null && caps.vision == null);
  const ctxLen =
    typeof caps?.contextLength === "number" && caps.contextLength >= 1024
      ? Math.floor(caps.contextLength)
      : null;

  const toggle = async (key: "tools" | "vision") => {
    const api = getDesktop();
    if (!api) return;
    const s = await api.getChatSettings();
    const prev = { ...(s.modelCapabilityOverrides || {}) };
    const cur = { ...(prev[modelId] || {}) };
    const nextVal = !(key === "tools" ? tools : vision);
    cur[key] = nextVal;
    prev[modelId] = cur;
    await api.saveChatSettings({
      ...chatSettingsPreservePayload(s),
      modelCapabilityOverrides: prev,
    });
    rememberModelCapability(modelId, cur);
    bump((n) => n + 1);
  };

  /** 循环写入 8k→16k→32k→64k→清除覆盖 */
  const cycleContextOverride = async () => {
    const api = getDesktop();
    if (!api) return;
    const s = await api.getChatSettings();
    const prev = { ...(s.modelCapabilityOverrides || {}) };
    const cur = { ...(prev[modelId] || {}) };
    const curCl = typeof cur.contextLength === "number" ? cur.contextLength : null;
    const nextCl = nextLocalContextOverride(curCl);
    if (nextCl == null) delete cur.contextLength;
    else cur.contextLength = nextCl;
    if (Object.keys(cur).length) prev[modelId] = cur;
    else delete prev[modelId];
    await api.saveChatSettings({
      ...chatSettingsPreservePayload(s),
      modelCapabilityOverrides: prev,
    });
    rememberModelCapability(modelId, {
      ...caps,
      contextLength: nextCl,
    });
    bump((n) => n + 1);
  };

  return (
    <div className="mt-1 flex flex-wrap gap-1">
      <button
        type="button"
        title="点击切换 tools 覆盖"
        onClick={() => void toggle("tools")}
        className={cn(
          "rounded px-1 py-0.5 text-[10px]",
          tools ? "bg-success/15 text-success" : "bg-muted text-muted-foreground",
        )}
      >
        {tools ? "工具" : "无工具"}
      </button>
      <button
        type="button"
        title="点击切换 vision 覆盖"
        onClick={() => void toggle("vision")}
        className={cn(
          "rounded px-1 py-0.5 text-[10px]",
          vision ? "bg-success/15 text-success" : "bg-muted text-muted-foreground",
        )}
      >
        {vision ? "视觉" : "无视觉"}
      </button>
      <button
        type="button"
        title={
          ctxLen
            ? `上下文约 ${ctxLen} token（点击可覆盖）`
            : "未探测到上下文窗口，点击设置覆盖（8k→16k→32k→64k→清除）"
        }
        onClick={() => void cycleContextOverride()}
        className={cn(
          "rounded px-1 py-0.5 text-[10px]",
          ctxLen ? "bg-success/15 text-success" : "bg-muted text-muted-foreground",
        )}
      >
        {ctxLen ? `窗 ${Math.round(ctxLen / 1024)}k` : "窗未探测"}
      </button>
      {unknown ? <span className="text-[10px] text-muted-foreground">未探测</span> : null}
    </div>
  );
}

export type CloudProvider = {
  id: string;
  name: string;
  isCurrent: boolean;
  baseUrl: string;
  models: string[];
  hasApiKey: boolean;
  apiKeyPreview: string;
  websiteUrl?: string;
  notes?: string;
  inputPrice?: number;
  outputPrice?: number;
  currency?: string;
};

type DrawerMode = "closed" | "cloud-create" | "cloud-edit" | "local";

const EMPTY_CLOUD_FORM: CloudForm = {
  name: "",
  providerId: "",
  endpoint: "",
  apiKey: "",
  homepage: "",
  defaultModel: "",
  extraModels: "",
  setAsCurrent: true,
  inputPrice: "",
  outputPrice: "",
  currency: "USD",
};

type Props = {
  onSettingsUpdated?: () => void;
};

type RowKey = `cloud:${string}` | `local:${string}`;

const rowKeyCloud = (id: string): RowKey => `cloud:${id}`;
const rowKeyLocal = (model: string): RowKey => `local:${model}`;

export function ModelsConnectionsPanel({ onSettingsUpdated }: Props) {
  const desktopReady = useDesktopReady();
  const desktop = useHasDesktop();
  const [providers, setProviders] = useState<CloudProvider[]>([]);
  const [busy, setBusy] = useState<"load" | "save" | "sync" | "local" | "batch" | null>(null);
  const saveApiReady =
    desktopReady &&
    desktop &&
    !!getDesktop()?.getChatSettings &&
    !!getDesktop()?.cloudProvidersListProviders;
  const actionGate = useDesktopActionGate(saveApiReady);
  const actionsLocked = !actionGate.canAct || busy !== null;
  const [selectedRows, setSelectedRows] = useState<Set<RowKey>>(new Set());

  const [drawer, setDrawer] = useState<DrawerMode>("closed");
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
  const [cloudForm, setCloudForm] = useState<CloudForm>(EMPTY_CLOUD_FORM);
  const [prevApiKeyPreview, setPrevApiKeyPreview] = useState<string>("");
  const [providerCustomOpen, setProviderCustomOpen] = useState(false);
  const [providerOptions, setProviderOptions] = useState<
    {
      name: string;
      needsCcr: boolean;
      defaultEndpoint?: string;
      defaultInputPrice?: number;
      defaultOutputPrice?: number;
      defaultCurrency?: string;
      canFetchModels?: boolean;
    }[]
  >([]);

  const [showPricingManager, setShowPricingManager] = useState(false);
  const [pricingEntries, setPricingEntries] = useState<
    Record<string, { input: string; output: string; currency?: string }>
  >({});
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchModelsError, setFetchModelsError] = useState("");
  const defaultPricingRef = useRef<Record<
    string,
    { inputPer1M: number; outputPer1M: number }
  > | null>(null);
  const [ollamaBase, setOllamaBase] = useState("http://127.0.0.1:11434");

  const [localModelCatalog, setLocalModelCatalog] = useState<string[]>([]);
  const [currentModelId, setCurrentModelId] = useState("");
  const [chatEnabledCloudProviders, setChatEnabledCloudProviders] = useState<string[]>([]);
  const [chatEnabledLocalModels, setChatEnabledLocalModels] = useState<string[]>([]);
  const [localPick, setLocalPick] = useState<Set<string>>(new Set());
  const [localTest, setLocalTest] = useState<{
    status: "idle" | "testing" | "ok" | "fail";
    message: string;
    discovered: string[];
  }>({ status: "idle", message: "", discovered: [] });
  /** 本机 live tags 中未入编目的对话模型数（仅提示，不自动写入） */
  const [pendingLocalNotInCatalog, setPendingLocalNotInCatalog] = useState(0);
  const [modelRouteLock, setModelRouteLock] = useState<"auto" | "local" | "cloud">("auto");
  const [agentTurnTokenLimit, setAgentTurnTokenLimit] = useState("0");
  const [agentTurnCostLimitUsd, setAgentTurnCostLimitUsd] = useState("0");

  const [confirmDelete, setConfirmDelete] = useState<{
    type: "cloud" | "local";
    id: string;
    name: string;
  } | null>(null);

  const closeDrawer = useCallback(() => {
    setDrawer("closed");
    setEditingProviderId(null);
    setCloudForm(EMPTY_CLOUD_FORM);
    setPrevApiKeyPreview("");
    setLocalPick(new Set());
    setProviderCustomOpen(false);
  }, []);

  const refreshPendingLocalNotInCatalog = useCallback(async (base: string, catalog: string[]) => {
    const api = getDesktop();
    if (!api?.listOllamaModels) {
      setPendingLocalNotInCatalog(0);
      return;
    }
    try {
      const r = await api.listOllamaModels(base.trim() || "http://127.0.0.1:11434");
      if (!r.ok || !Array.isArray(r.models)) {
        setPendingLocalNotInCatalog(0);
        return;
      }
      const cat = new Set(catalog);
      const n = r.models.filter((m) => m && !isEmbeddingModelId(m) && !cat.has(m)).length;
      setPendingLocalNotInCatalog(n);
    } catch {
      setPendingLocalNotInCatalog(0);
    }
  }, []);

  const loadLocalSettings = useCallback(async () => {
    const api = getDesktop();
    if (!api) return;
    const s = await api.getChatSettings();
    const base = s.ollamaBase?.trim() || "http://127.0.0.1:11434";
    setOllamaBase(base);
    setCurrentModelId(s.model?.trim() || "");
    setChatEnabledCloudProviders([...(s.chatEnabledCloudProviders ?? [])]);
    setChatEnabledLocalModels([...(s.chatEnabledLocalModels ?? [])]);
    setModelRouteLock(
      s.modelRouteLock === "local" || s.modelRouteLock === "cloud" ? s.modelRouteLock : "auto",
    );
    setAgentTurnTokenLimit(String(Math.max(0, Number(s.agentTurnTokenLimit) || 0)));
    setAgentTurnCostLimitUsd(String(Math.max(0, Number(s.agentTurnCostLimitUsd) || 0)));
    let catalog = [...(s.localModelCatalog ?? [])];
    if (!catalog.length && s.model?.trim()) {
      const probe = await api.listOllamaModels(base);
      const mid = s.model.trim();
      if (probe.ok && (probe.models ?? []).includes(mid)) {
        catalog = [mid];
        await api.saveChatSettings({
          ...chatSettingsPreservePayload(s),
          localModelCatalog: catalog,
        });
      }
    }
    setLocalModelCatalog(catalog);
    setLocalTest({ status: "idle", message: "", discovered: [] });
    await refreshPendingLocalNotInCatalog(base, catalog);
  }, [refreshPendingLocalNotInCatalog]);

  const refreshProviders = useCallback(async () => {
    const api = getDesktop();
    if (!api?.cloudProvidersListProviders) return;
    setBusy("load");
    try {
      const r = await api.cloudProvidersListProviders();
      if (!r.ok) {
        toast.error(normalizeRpcErrorMessage(r.error) || "读取云模型失败");
        setProviders([]);
        return;
      }
      const allProviders = r.providers ?? [];
      const s = await api.getChatSettings();
      const catalogIds = new Set(
        (s.cloudProviderCatalog ?? []).map((id) => String(id || "").trim()).filter(Boolean),
      );
      setProviders(allProviders.filter((p) => catalogIds.has(p.id)));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "读取云模型失败");
      setProviders([]);
    } finally {
      setBusy(null);
    }
  }, []);

  const refreshAll = useCallback(async () => {
    await refreshProviders();
    await loadLocalSettings();
  }, [loadLocalSettings, refreshProviders]);

  const saveAgentGuardrails = async () => {
    const api = getDesktop();
    if (!api) return;
    setBusy("save");
    try {
      const s = await api.getChatSettings();
      await api.saveChatSettings({
        ...chatSettingsPreservePayload(s),
        modelRouteLock,
        agentTurnTokenLimit: Math.max(0, Math.floor(Number(agentTurnTokenLimit) || 0)),
        agentTurnCostLimitUsd: Math.max(0, Number(agentTurnCostLimitUsd) || 0),
      });
      toast.success("Agent 路由与预算护栏已保存");
      onSettingsUpdated?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存护栏失败");
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => {
    if (desktopReady && desktop) void refreshAll();
  }, [desktopReady, desktop, refreshAll]);

  // 打开云供应商抽屉时从服务端拉取完整的云供应商列表（含编辑模式）
  useEffect(() => {
    if (drawer !== "cloud-create" && drawer !== "cloud-edit") return;
    const api = getDesktop();
    if (!api?.cloudProvidersListKnownProviders) return;
    let cancelled = false;
    api
      .cloudProvidersListKnownProviders()
      .then((r) => {
        if (cancelled || !r.ok) return;
        setProviderOptions(r.providers);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [drawer, editingProviderId]);

  const localCatalogSet = useMemo(() => new Set(localModelCatalog), [localModelCatalog]);
  const cloudChatEnabledSet = useMemo(
    () => new Set(chatEnabledCloudProviders),
    [chatEnabledCloudProviders],
  );
  const localChatEnabledSet = useMemo(
    () => new Set(chatEnabledLocalModels),
    [chatEnabledLocalModels],
  );

  const allRowKeys = useMemo(
    () => [
      ...providers.map((p) => rowKeyCloud(p.id)),
      ...localModelCatalog.map((m) => rowKeyLocal(m)),
    ],
    [localModelCatalog, providers],
  );

  const toggleRowSelection = (key: RowKey) => {
    setSelectedRows((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectAllRows = () => {
    setSelectedRows((prev) => (prev.size === allRowKeys.length ? new Set() : new Set(allRowKeys)));
  };

  const clearRowSelection = () => setSelectedRows(new Set());

  const selectedCloudIds = useMemo(
    () =>
      [...selectedRows]
        .filter((k): k is RowKey => k.startsWith("cloud:"))
        .map((k) => k.slice("cloud:".length)),
    [selectedRows],
  );

  const selectedLocalModels = useMemo(
    () =>
      [...selectedRows]
        .filter((k): k is RowKey => k.startsWith("local:"))
        .map((k) => k.slice("local:".length)),
    [selectedRows],
  );

  const pickChatModelAfterDisable = (
    mode: "claude-code" | "local-mcp",
    current: string,
    cloudModels: Set<string>,
    localModels: string[],
  ) => {
    const cur = current.trim();
    if (mode === "local-mcp") {
      if (cur && localModels.includes(cur)) return cur;
      return localModels[0] || AUTO_MODEL_ID;
    }
    if (cur && cloudModels.has(cur)) return cur;
    return cloudModels.values().next().value || AUTO_MODEL_ID;
  };

  const openCloudCreate = () => {
    setEditingProviderId(null);
    setCloudForm(EMPTY_CLOUD_FORM);
    setPrevApiKeyPreview("");
    setProviderCustomOpen(false);
    setDrawer("cloud-create");
  };

  const openCloudEdit = (p: CloudProvider) => {
    const models = p.models.filter(Boolean);
    const preview = p.hasApiKey ? p.apiKeyPreview : "";
    setEditingProviderId(p.id);
    setPrevApiKeyPreview(preview);
    // 根据供应商名称取默认 API 端点，覆盖旧的 ccr 代理地址
    const match = providerOptions.find((o) => o.name === p.name);
    const storedUrl = p.baseUrl || "";
    const endpoint =
      match?.defaultEndpoint && /127\.0\.0\.1:3456/.test(storedUrl)
        ? match.defaultEndpoint
        : storedUrl;
    setCloudForm({
      name: p.name,
      providerId: p.id,
      endpoint,
      apiKey: preview,
      homepage: p.websiteUrl || "",
      defaultModel: models[0] || "",
      extraModels: models.slice(1).join(", "),
      setAsCurrent: p.isCurrent,
      inputPrice: p.inputPrice ? String(p.inputPrice) : "",
      outputPrice: p.outputPrice ? String(p.outputPrice) : "",
      currency: p.currency || "USD",
    });
    setDrawer("cloud-edit");
  };

  const openLocalConfig = async () => {
    await loadLocalSettings();
    setLocalPick(new Set());
    setDrawer("local");
    // 打开抽屉即 live 探测本机 tags（显式用户动作；不静默写入编目）
    void testLocalConnection();
  };

  const refreshCloudModels = async () => {
    const api = getDesktop();
    if (!api?.cloudProvidersRefreshCloudModels) return;
    setBusy("sync");
    try {
      const r = await api.cloudProvidersRefreshCloudModels({ fetchRemote: true });
      if (!r.ok) {
        toast.error(normalizeRpcErrorMessage(r.error) || "刷新云模型列表失败");
        return;
      }
      toast.success(`已合并 ${r.models?.length ?? 0} 个云模型`);
      onSettingsUpdated?.();
    } finally {
      setBusy(null);
    }
  };

  const saveCloudProvider = async () => {
    const api = getDesktop();
    if (!api?.cloudProvidersUpsertProvider) {
      toast.error(BRIDGE_OFFLINE_TOAST);
      return;
    }
    const {
      name,
      providerId,
      endpoint,
      apiKey,
      homepage,
      defaultModel: dm,
      extraModels,
      setAsCurrent,
      inputPrice,
      outputPrice,
    } = cloudForm;
    if (!name.trim() || !endpoint.trim() || !dm.trim()) {
      toast.error("请填写名称、API 端点与默认模型");
      return;
    }
    const trimmedId = providerId.trim();
    const targetId = editingProviderId || trimmedId;
    // 编辑时若未改动预览 Key，发送空串让后端保留原 Key
    const actualApiKey =
      editingProviderId && prevApiKeyPreview && apiKey.trim() === prevApiKeyPreview
        ? ""
        : apiKey.trim();
    if (!editingProviderId && !actualApiKey) {
      toast.error("新建须填写 API Key");
      return;
    }
    if (!editingProviderId && trimmedId && providers.some((p) => p.id === trimmedId)) {
      toast.error(`供应商 ID「${trimmedId}」已存在，请修改已有条目`);
      return;
    }
    setBusy("save");
    try {
      const r = await api.cloudProvidersUpsertProvider({
        id: targetId || undefined,
        name: name.trim(),
        endpoint: endpoint.trim(),
        apiKey: actualApiKey,
        homepage: homepage.trim(),
        sonnetModel: dm.trim(),
        haikuModel: dm.trim(),
        opusModel: dm.trim(),
        extraModels: extraModels.trim(),
        setCurrent: setAsCurrent,
        inputPrice: Number(inputPrice) || undefined,
        outputPrice: Number(outputPrice) || undefined,
        currency: cloudForm.currency || undefined,
        syncWorkbench: true,
      });
      if (!r.ok) {
        toast.error(normalizeRpcErrorMessage(r.error) || "保存失败");
        return;
      }
      if (setAsCurrent) {
        const latest = await api.getChatSettings();
        const nextCloud = [
          ...new Set([...(latest.chatEnabledCloudProviders ?? []), r.providerId || targetId]),
        ];
        await api.saveChatSettings({
          ...chatSettingsPreservePayload(latest),
          chatEnabledCloudProviders: nextCloud,
          model: dm.trim() || latest.model,
        });
        setChatEnabledCloudProviders(nextCloud);
        setCurrentModelId(dm.trim() || latest.model?.trim() || "");
      }
      toast.success(editingProviderId ? `已更新「${name.trim()}」` : `已添加「${name.trim()}」`);
      closeDrawer();
      await refreshProviders();
      try {
        await api.cloudProvidersRefreshCloudModels?.({ fetchRemote: true });
      } catch {
        /* ignore */
      }
      onSettingsUpdated?.();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "保存失败");
    } finally {
      setBusy(null);
    }
  };

  const openPricingManager = useCallback(async () => {
    const api = getDesktop();
    if (!api) return;
    const [s, defaultPricing] = await Promise.all([
      api.getChatSettings(),
      api.getDefaultModelPricing?.() ?? Promise.resolve(undefined),
    ]);
    if (defaultPricing) defaultPricingRef.current = defaultPricing;
    const tokenPricing = s.tokenPricing || {};
    const defMap = defaultPricing || {};
    const entries: Record<string, { input: string; output: string; currency?: string }> = {};
    for (const p of providers) {
      const providerCurrency = String(p.currency || "USD")
        .trim()
        .toUpperCase();
      for (const m of p.models ?? []) {
        if (!m) continue;
        const existing = tokenPricing[m];
        const def = defMap[m];
        const entryCurrency = existing?.currency || providerCurrency;
        entries[m] = {
          input:
            existing?.inputPer1M != null
              ? String(existing.inputPer1M)
              : def?.inputPer1M != null
                ? String(def.inputPer1M)
                : p.inputPrice != null
                  ? String(p.inputPrice)
                  : "",
          output:
            existing?.outputPer1M != null
              ? String(existing.outputPer1M)
              : def?.outputPer1M != null
                ? String(def.outputPer1M)
                : p.outputPrice != null
                  ? String(p.outputPrice)
                  : "",
          currency: entryCurrency === "USD" ? undefined : entryCurrency,
        };
      }
    }
    // 补充只有 tokenPricing / defaultPricing 中有但 providers 中不存在的模型
    for (const [m, v] of Object.entries(tokenPricing)) {
      if (!entries[m] && m) {
        const cur = v?.currency && v.currency !== "USD" ? v.currency : undefined;
        entries[m] = {
          input: v?.inputPer1M != null ? String(v.inputPer1M) : "",
          output: v?.outputPer1M != null ? String(v.outputPer1M) : "",
          currency: cur,
        };
      }
    }
    for (const [m, v] of Object.entries(defMap)) {
      if (!entries[m] && m) {
        entries[m] = {
          input: v?.inputPer1M != null ? String(v.inputPer1M) : "",
          output: v?.outputPer1M != null ? String(v.outputPer1M) : "",
        };
      }
    }
    setPricingEntries(entries);
    setShowPricingManager(true);
  }, [providers]);

  const savePricingEntries = useCallback(async () => {
    const api = getDesktop();
    if (!api) return;
    setBusy("save");
    try {
      const s = await api.getChatSettings();
      const tokenPricing: Record<
        string,
        { inputPer1M: number; outputPer1M: number; currency?: string }
      > = {};
      for (const [model, v] of Object.entries(pricingEntries)) {
        const input = Number(v.input);
        const output = Number(v.output);
        if (input > 0 || output > 0) {
          const entry: { inputPer1M: number; outputPer1M: number; currency?: string } = {
            inputPer1M: input,
            outputPer1M: output,
          };
          if (v.currency && v.currency !== "USD") entry.currency = v.currency;
          tokenPricing[model] = entry;
        }
      }
      await api.saveChatSettings({
        ...chatSettingsPreservePayload(s),
        tokenPricing,
      });
      toast.success("模型单价已保存");
      setShowPricingManager(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "保存失败");
    } finally {
      setBusy(null);
    }
  }, [pricingEntries]);

  const fillDefaultPricing = useCallback(async () => {
    const api = getDesktop();
    if (!api?.getDefaultModelPricing) {
      toast.info("无法获取默认单价数据");
      return;
    }
    const [defaultPricing, s] = await Promise.all([
      api.getDefaultModelPricing(),
      api.getChatSettings(),
    ]);
    if (defaultPricing) defaultPricingRef.current = defaultPricing;
    const def = defaultPricing || {};
    const tokenPricing = s.tokenPricing || {};

    const modelProviderCurrency = new Map<string, string>();
    const providerPriceMap: Record<string, { input: number; output: number; currency?: string }> =
      {};
    for (const p of providers) {
      const providerCurrency = String(p.currency || "USD")
        .trim()
        .toUpperCase();
      for (const m of p.models ?? []) {
        if (!m) continue;
        modelProviderCurrency.set(m, providerCurrency);
        if (p.inputPrice != null && !providerPriceMap[m]) {
          providerPriceMap[m] = {
            input: p.inputPrice,
            output: p.outputPrice ?? p.inputPrice,
            currency: providerCurrency === "USD" ? undefined : providerCurrency,
          };
        }
      }
    }

    const allModels = new Set<string>();
    for (const p of providers) {
      for (const m of p.models ?? []) {
        if (m) allModels.add(m);
      }
    }
    for (const m of Object.keys(tokenPricing)) {
      if (m) allModels.add(m);
    }
    for (const m of Object.keys(def)) {
      if (m) allModels.add(m);
    }

    if (allModels.size === 0) {
      toast.message("暂无可更新的云模型");
      return;
    }

    const next: Record<string, { input: string; output: string; currency?: string }> = {};
    for (const model of allModels) {
      const provPrice = providerPriceMap[model];
      const defPrice = def[model];
      const existing = tokenPricing[model];
      const providerCurrency = modelProviderCurrency.get(model);
      const providerCurToken =
        providerCurrency && providerCurrency !== "USD" ? providerCurrency : undefined;

      const input = provPrice
        ? String(provPrice.input)
        : defPrice?.inputPer1M != null
          ? String(defPrice.inputPer1M)
          : existing?.inputPer1M != null
            ? String(existing.inputPer1M)
            : "";
      const output = provPrice
        ? String(provPrice.output)
        : defPrice?.outputPer1M != null
          ? String(defPrice.outputPer1M)
          : existing?.outputPer1M != null
            ? String(existing.outputPer1M)
            : "";
      const currency = provPrice?.currency || providerCurToken || undefined;

      next[model] = { input, output, currency };
    }

    setPricingEntries(next);
    toast.success(`已更新 ${allModels.size} 个云模型单价`);
  }, [providers]);

  const handleFetchModels = useCallback(async () => {
    const api = getDesktop();
    if (!api?.cloudProvidersFetchProviderModels) {
      toast.error(BRIDGE_OFFLINE_TOAST);
      return;
    }
    const { name, endpoint, apiKey } = cloudForm;
    if (!name.trim()) {
      toast.error("请先填写供应商名称");
      return;
    }
    // 编辑时 key 未改动则发空串，后端自动查找已存储的 key
    const actualKey =
      editingProviderId && prevApiKeyPreview && apiKey.trim() === prevApiKeyPreview
        ? ""
        : apiKey.trim();
    // 捕获调用时正在编辑的供应商 ID，用于异步完成后校验一致性
    const callEditingId = editingProviderId;
    setFetchingModels(true);
    setFetchModelsError("");
    try {
      const r = await api.cloudProvidersFetchProviderModels({
        providerName: name.trim(),
        endpoint: endpoint.trim() || undefined,
        apiKey: actualKey,
      });
      // 异步返回后若已切换为其他供应商编辑，放弃本次结果
      if (callEditingId !== editingProviderId) return;
      if (!r.ok || !Array.isArray(r.models) || r.models.length === 0) {
        setFetchModelsError(
          formatFetchModelsError(r.error || "未获取到模型，请检查 API Key 与端点", name.trim()),
        );
        return;
      }
      // 通用启发式：从模型列表中自动推荐最适合聊天的默认模型
      const suggestDefault = (models: string[]): string => {
        const chatCandidates = models.filter((id) => {
          const l = id.toLowerCase();
          if (l.includes("embedding") || l.includes("embed")) return false;
          if (l.includes("moderation")) return false;
          if (l.includes("tts") || l === "whisper-1") return false;
          if (l.includes("dall-e") || l.includes("dall·e")) return false;
          // 跳过 OpenAI 遗留非聊天基础模型（babbage/davinci/curie/ada），除非有 instruct/gpt 后缀
          if (/^(babbage|davinci|curie|ada)\b/i.test(l) && !/instruct|gpt/i.test(l)) return false;
          return true;
        });
        if (chatCandidates.length === 0) return models[0] || "";
        // 进一步优选：含常见聊天模型关键词的排前面
        const chatKeywords =
          /gpt|chat|claude|gemini|sonnet|opus|haiku|turbo|4o|4\.5|o1|o3|reasoner|flash|mini|pro|instruct/i;
        const preferred = chatCandidates.filter((id) => chatKeywords.test(id));
        return (preferred.length > 0 ? preferred[0] : chatCandidates[0]) || models[0] || "";
      };
      const first = suggestDefault(r.models);
      const rest = r.models.filter((m) => m !== first);
      setCloudForm((f) => ({
        ...f,
        defaultModel: first,
        extraModels: rest.join(", "),
        ...(typeof r.defaultInputPrice === "number" && r.defaultInputPrice > 0
          ? { inputPrice: String(r.defaultInputPrice) }
          : {}),
        ...(typeof r.defaultOutputPrice === "number" && r.defaultOutputPrice > 0
          ? { outputPrice: String(r.defaultOutputPrice) }
          : {}),
        ...(r.defaultCurrency ? { currency: r.defaultCurrency } : {}),
      }));
      const currencyHint =
        r.defaultCurrency && r.defaultCurrency !== "USD" ? `，币种 ${r.defaultCurrency}` : "";
      toast.success(`已获取 ${r.models.length} 个模型${currencyHint}`);
    } catch (e) {
      setFetchModelsError(
        formatFetchModelsError(e instanceof Error ? e.message : "获取失败", cloudForm.name.trim()),
      );
    } finally {
      setFetchingModels(false);
    }
  }, [cloudForm, editingProviderId, prevApiKeyPreview]);

  const saveOllamaBase = async () => {
    const api = getDesktop();
    if (!api) return;
    const s = await api.getChatSettings();
    await api.saveChatSettings({
      ...chatSettingsPreservePayload(s),
      ollamaBase: ollamaBase.trim(),
    });
  };

  const testLocalConnection = async () => {
    const api = getDesktop();
    if (!api) return;
    setLocalTest({ status: "testing", message: "正在连接本机 Ollama…", discovered: [] });
    setBusy("local");
    try {
      const base = ollamaBase.trim() || "http://127.0.0.1:11434";
      const r = await api.listOllamaModels(base);
      if (r.ok && r.models?.length) {
        const discovered = r.models.filter(Boolean);
        const notAdded = discovered.filter((m) => !localModelCatalog.includes(m));
        setLocalPick(new Set(notAdded));
        if (r.modelDetails?.length) {
          const { rememberModelCapabilities } = await import("@/lib/model-capability-cache");
          rememberModelCapabilities(r.modelDetails);
        }
        if (typeof api.modelsCapabilities === "function") {
          try {
            await api.modelsCapabilities({ action: "refreshLocal", ollamaBase: base });
          } catch {
            /* ignore */
          }
        }
        setLocalTest({
          status: "ok",
          message: `连接成功，发现 ${discovered.length} 个模型`,
          discovered,
        });
        await saveOllamaBase();
        // 启用/编目 ∩ 本机 tags：剔除已卸载残留，避免聊天再选到未 pull 标签
        const installed = new Set(discovered);
        const s = await api.getChatSettings();
        const prevEnabled = s.chatEnabledLocalModels ?? [];
        const prevCatalog = s.localModelCatalog ?? [];
        const nextEnabled = prevEnabled.filter((m) => installed.has(m));
        const nextCatalog = prevCatalog.filter((m) => installed.has(m));
        const nextPreferred =
          s.preferredLocalModel && installed.has(s.preferredLocalModel)
            ? s.preferredLocalModel
            : nextEnabled[0] || "";
        const mid = String(s.model || "").trim();
        const wasLocalPick =
          !!mid && mid !== "auto" && (prevCatalog.includes(mid) || prevEnabled.includes(mid));
        const nextModel = wasLocalPick && !installed.has(mid) ? "auto" : mid || "auto";
        if (
          nextEnabled.length !== prevEnabled.length ||
          nextCatalog.length !== prevCatalog.length ||
          nextPreferred !== (s.preferredLocalModel || "") ||
          nextModel !== mid
        ) {
          await api.saveChatSettings({
            ...chatSettingsPreservePayload(s),
            chatEnabledLocalModels: nextEnabled,
            localModelCatalog: nextCatalog,
            preferredLocalModel: nextPreferred,
            model: nextModel,
          });
          setChatEnabledLocalModels(nextEnabled);
          setLocalModelCatalog(nextCatalog);
        }
      } else {
        setLocalTest({
          status: "fail",
          message: normalizeRpcErrorMessage(r.error) || "无法连接或未安装模型",
          discovered: [],
        });
      }
    } catch (e) {
      setLocalTest({
        status: "fail",
        message: e instanceof Error ? e.message : "连接失败",
        discovered: [],
      });
    } finally {
      setBusy(null);
    }
  };

  const toggleLocalPick = (model: string) => {
    if (localCatalogSet.has(model)) return;
    setLocalPick((prev) => {
      const next = new Set(prev);
      if (next.has(model)) next.delete(model);
      else next.add(model);
      return next;
    });
  };

  const selectAllLocalPick = () => {
    const notAdded = localTest.discovered.filter((m) => !localCatalogSet.has(m));
    setLocalPick(new Set(notAdded));
  };

  const deleteCloudProvider = (p: CloudProvider) => {
    if (cloudChatEnabledSet.has(p.id)) {
      toast.error("请先在聊天中停用该供应商，再删除");
      return;
    }
    setConfirmDelete({ type: "cloud", id: p.id, name: p.name });
  };

  const deleteCloudProviderAction = async (id: string, name: string) => {
    const api = getDesktop();
    if (!api?.cloudProvidersDeleteProvider) {
      toast.error(BRIDGE_OFFLINE_TOAST);
      return;
    }
    setBusy("save");
    try {
      const r = await api.cloudProvidersDeleteProvider({ providerId: id });
      if (!r.ok) {
        toast.error(normalizeRpcErrorMessage(r.error) || "删除失败");
        return;
      }
      toast.success(`已删除「${name}」`);
      await refreshProviders();
      onSettingsUpdated?.();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "删除失败");
    } finally {
      setBusy(null);
    }
  };

  const removeLocalModel = (model: string) => {
    if (localChatEnabledSet.has(model)) {
      toast.error("请先在聊天中停用该模型，再删除");
      return;
    }
    setConfirmDelete({ type: "local", id: model, name: model });
  };

  const deleteLocalModelAction = async (id: string) => {
    const api = getDesktop();
    if (!api) return;
    setBusy("local");
    try {
      const s = await api.getChatSettings();
      const catalog = (s.localModelCatalog ?? []).filter((m) => m !== id);
      const nextLocalEnabled = (s.chatEnabledLocalModels ?? []).filter((m) => m !== id);
      const nextModel = s.model === id ? (catalog[0] ?? AUTO_MODEL_ID) : (s.model ?? "");
      const nextMcp = s.localOllamaModel === id ? (catalog[0] ?? "") : (s.localOllamaModel ?? "");
      await api.saveChatSettings({
        ...chatSettingsPreservePayload(s),
        localModelCatalog: catalog,
        chatEnabledLocalModels: nextLocalEnabled,
        model: nextModel,
        localOllamaModel: nextMcp,
      });
      setLocalModelCatalog(catalog);
      setChatEnabledLocalModels(nextLocalEnabled);
      await refreshPendingLocalNotInCatalog(ollamaBase, catalog);
      toast.success(`已删除「${id}」`);
      onSettingsUpdated?.();
    } finally {
      setBusy(null);
    }
  };

  const finishLocalDrawer = async () => {
    const api = getDesktop();
    if (!api) return;
    setBusy("local");
    try {
      const toAdd = [...localPick].filter((m) => !localModelCatalog.includes(m));
      const s = await api.getChatSettings();
      const catalog =
        toAdd.length > 0
          ? [...new Set([...(s.localModelCatalog ?? []), ...toAdd])]
          : [...(s.localModelCatalog ?? [])];
      // 与「加入未编目」对齐：勾选完成 = 编目并启用进选择器
      const nextEnabled =
        toAdd.length > 0
          ? [...new Set([...(s.chatEnabledLocalModels ?? []), ...toAdd])]
          : [...(s.chatEnabledLocalModels ?? [])];
      await api.saveChatSettings({
        ...chatSettingsPreservePayload(s),
        ollamaBase: ollamaBase.trim(),
        localModelCatalog: catalog,
        ...(toAdd.length > 0
          ? {
              chatEnabledLocalModels: nextEnabled,
              model: s.model?.trim() || toAdd[0],
              localOllamaModel: s.localOllamaModel?.trim() || toAdd[0],
            }
          : {}),
      });
      setLocalModelCatalog(catalog);
      if (toAdd.length > 0) setChatEnabledLocalModels(nextEnabled);
      await refreshPendingLocalNotInCatalog(ollamaBase, catalog);
      if (toAdd.length > 0) {
        toast.success(`已加入并启用 ${toAdd.length} 个`);
      }
      closeDrawer();
      onSettingsUpdated?.();
    } finally {
      setBusy(null);
    }
  };

  /** 探测本机 tags，把未入编目的对话模型写入 localModelCatalog（不猜、不静默启用） */
  const addPendingLocalToCatalog = async () => {
    const api = getDesktop();
    if (!api?.listOllamaModels) return;
    setBusy("local");
    try {
      const base = ollamaBase.trim() || "http://127.0.0.1:11434";
      const r = await api.listOllamaModels(base);
      if (!r.ok || !Array.isArray(r.models)) {
        toast.message(normalizeRpcErrorMessage(r.error) || "无法探测本机模型");
        return;
      }
      const s = await api.getChatSettings();
      const prev = s.localModelCatalog ?? [];
      const cat = new Set(prev);
      const toAdd = r.models.filter((m) => m && !isEmbeddingModelId(m) && !cat.has(m));
      if (!toAdd.length) {
        setPendingLocalNotInCatalog(0);
        toast.message("没有未加入编目的本机模型");
        return;
      }
      const catalog = [...new Set([...prev, ...toAdd])];
      // 用户点「加入未编目」= 编目并启用进选择器；不静默改当前 model
      const nextEnabled = [...new Set([...(s.chatEnabledLocalModels ?? []), ...toAdd])];
      await api.saveChatSettings({
        ...chatSettingsPreservePayload(s),
        ollamaBase: base,
        localModelCatalog: catalog,
        chatEnabledLocalModels: nextEnabled,
      });
      setLocalModelCatalog(catalog);
      setChatEnabledLocalModels(nextEnabled);
      setPendingLocalNotInCatalog(0);
      toast.success(`已加入并启用 ${toAdd.length} 个`);
      onSettingsUpdated?.();
    } catch (e) {
      toast.message(e instanceof Error ? e.message : "加入编目失败");
    } finally {
      setBusy(null);
    }
  };

  const batchEnableSelected = async () => {
    if (selectedRows.size === 0) {
      toast.message("请先勾选要启用的条目");
      return;
    }

    const api = getDesktop();
    if (!api) return;

    const toEnableCloud = providers.filter(
      (p) => selectedCloudIds.includes(p.id) && !cloudChatEnabledSet.has(p.id),
    );
    const toEnableLocal = selectedLocalModels.filter((m) => !localChatEnabledSet.has(m));

    if (!toEnableCloud.length && !toEnableLocal.length) {
      toast.message("所选条目均已启用");
      return;
    }

    setBusy("batch");
    try {
      if (toEnableCloud.length && api.cloudProvidersSetCurrentProvider) {
        const anchor = toEnableCloud[toEnableCloud.length - 1]!;
        const model = anchor.models[0] || "";
        const r = await api.cloudProvidersSetCurrentProvider({
          providerId: anchor.id,
          model,
          syncWorkbench: false,
        });
        if (!r.ok) {
          toast.error(normalizeRpcErrorMessage(r.error) || "批量启用失败");
          return;
        }
      }

      const s = await api.getChatSettings();
      const nextCloud = [
        ...new Set([...chatEnabledCloudProviders, ...toEnableCloud.map((p) => p.id)]),
      ];
      const nextLocal = [...new Set([...chatEnabledLocalModels, ...toEnableLocal])];

      let nextModel = s.model?.trim() || currentModelId;
      if (toEnableCloud.length) {
        const anchor = toEnableCloud[toEnableCloud.length - 1]!;
        const cloudModel = anchor.models[0] || "";
        if (
          !nextModel ||
          isAutoModelSelection(nextModel) ||
          toEnableCloud.some((p) => p.models.includes(nextModel))
        ) {
          nextModel =
            nextModel && toEnableCloud.some((p) => p.models.includes(nextModel))
              ? nextModel
              : cloudModel || nextModel || AUTO_MODEL_ID;
        }
      }
      if (toEnableLocal.length && (!nextModel || isAutoModelSelection(nextModel))) {
        nextModel = toEnableLocal[0]!;
      }

      const nextLocalOllama =
        toEnableLocal.length > 0
          ? nextLocal.includes(s.localOllamaModel?.trim() ?? "")
            ? s.localOllamaModel
            : toEnableLocal[0]
          : s.localOllamaModel;

      await api.saveChatSettings({
        ...chatSettingsPreservePayload(s),
        chatEnabledCloudProviders: nextCloud,
        chatEnabledLocalModels: nextLocal,
        model: nextModel,
        localOllamaModel: nextLocalOllama ?? "",
      });

      setChatEnabledCloudProviders(nextCloud);
      setChatEnabledLocalModels(nextLocal);
      setCurrentModelId(nextModel);

      const parts: string[] = [];
      if (toEnableCloud.length) parts.push(`${toEnableCloud.length} 个云模型`);
      if (toEnableLocal.length) parts.push(`${toEnableLocal.length} 个本地模型`);
      toast.success(`已批量启用 ${parts.join("、")}`);

      if (toEnableCloud.length) await refreshProviders();
      clearRowSelection();
      onSettingsUpdated?.();
    } finally {
      setBusy(null);
    }
  };

  const batchDisableSelected = async () => {
    if (selectedRows.size === 0) {
      toast.message("请先勾选要停用的条目");
      return;
    }

    const api = getDesktop();
    if (!api) return;

    setBusy("batch");
    try {
      const s = await api.getChatSettings();
      let nextCloud = [...chatEnabledCloudProviders];
      let nextLocal = [...chatEnabledLocalModels];
      let disabledCloud = 0;
      let disabledLocal = 0;

      for (const id of selectedCloudIds) {
        if (!cloudChatEnabledSet.has(id)) continue;
        nextCloud = nextCloud.filter((x) => x !== id);
        disabledCloud += 1;
      }
      for (const model of selectedLocalModels) {
        if (!localChatEnabledSet.has(model)) continue;
        nextLocal = nextLocal.filter((m) => m !== model);
        disabledLocal += 1;
      }

      const total = disabledCloud + disabledLocal;
      if (!total) {
        toast.message("所选条目均未启用");
        return;
      }

      const nextCloudModels = new Set<string>();
      for (const prov of providers) {
        if (!nextCloud.includes(prov.id)) continue;
        for (const m of prov.models) if (m) nextCloudModels.add(m);
      }
      const cur = s.model?.trim() || currentModelId;
      let nextModel = cur;
      if (nextCloud.length) {
        nextModel = pickChatModelAfterDisable("claude-code", cur, nextCloudModels, []);
      } else if (nextLocal.length) {
        nextModel = pickChatModelAfterDisable("local-mcp", cur, new Set(), nextLocal);
      } else {
        nextModel = pickChatModelAfterDisable(
          s.orchestrationMode === "local-mcp" ? "local-mcp" : "claude-code",
          cur,
          nextCloudModels,
          nextLocal,
        );
      }

      await api.saveChatSettings({
        ...chatSettingsPreservePayload(s),
        chatEnabledCloudProviders: nextCloud,
        chatEnabledLocalModels: nextLocal,
        model: nextModel,
        localOllamaModel: nextLocal[0] || s.localOllamaModel,
        ...(nextCloud.length
          ? { orchestrationMode: "claude-code" as const }
          : nextLocal.length
            ? { orchestrationMode: "local-mcp" as const }
            : {}),
      });
      setChatEnabledCloudProviders(nextCloud);
      setChatEnabledLocalModels(nextLocal);
      setCurrentModelId(nextModel);
      toast.success(`已批量停用 ${total} 项`);
      clearRowSelection();
      onSettingsUpdated?.();
    } finally {
      setBusy(null);
    }
  };

  const syncWorkbench = async () => {
    const api = getDesktop();
    if (!api?.cloudProvidersSyncWorkbench) return;
    setBusy("sync");
    try {
      const r = await api.cloudProvidersSyncWorkbench();
      if (!r.ok) {
        toast.error(normalizeRpcErrorMessage(r.error) || "同步失败");
        return;
      }
      toast.success(`已同步：${r.providerName} → ${r.model}`);
      onSettingsUpdated?.();
    } finally {
      setBusy(null);
    }
  };

  if (!desktopReady || actionGate.phase === "hydrating") {
    return (
      <p className="text-[12.5px] text-muted-foreground" role="status" aria-live="polite">
        {actionGate.blockHint || DESKTOP_HYDRATING}
      </p>
    );
  }
  if (!desktop || actionGate.phase === "offline") {
    return (
      <p className="text-[12.5px] text-muted-foreground" role="status">
        {actionGate.blockHint || BRIDGE_OFFLINE_TOAST}
      </p>
    );
  }

  return (
    <div className="w-full space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={actionsLocked}
          title={!actionGate.canAct ? actionGate.blockHint : undefined}
          onClick={openCloudCreate}
          className="btn-gradient-primary inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] font-semibold shadow-sm disabled:opacity-40"
        >
          <Plus className="h-3.5 w-3.5" /> 添加云模型
        </button>
        <button
          type="button"
          disabled={actionsLocked}
          title={
            !actionGate.canAct
              ? actionGate.blockHint
              : pendingLocalNotInCatalog > 0
                ? `本机有 ${pendingLocalNotInCatalog} 个已装模型未加入编目`
                : undefined
          }
          onClick={() => void openLocalConfig()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-1.5 text-[12.5px] font-medium transition hover:bg-secondary disabled:opacity-40"
          data-testid="models-config-local"
        >
          <Cpu className="h-3.5 w-3.5" /> 配置本地模型
          {pendingLocalNotInCatalog > 0 ? (
            <span
              className="rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-200"
              data-testid="models-pending-local-count"
            >
              未加入 {pendingLocalNotInCatalog}
            </span>
          ) : null}
        </button>
        {pendingLocalNotInCatalog > 0 ? (
          <button
            type="button"
            disabled={actionsLocked || busy !== null}
            title={
              !actionGate.canAct
                ? actionGate.blockHint
                : `把本机已装、尚未编目的 ${pendingLocalNotInCatalog} 个对话模型写入目录`
            }
            onClick={() => void addPendingLocalToCatalog()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-[12.5px] font-medium text-amber-900 transition hover:bg-amber-500/15 disabled:opacity-40 dark:text-amber-100"
            data-testid="models-add-pending-local"
          >
            加入未编目
          </button>
        ) : null}
        <button
          type="button"
          disabled={actionsLocked}
          title={!actionGate.canAct ? actionGate.blockHint : undefined}
          onClick={() => void refreshAll()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-1.5 text-[12.5px] font-medium transition hover:bg-secondary disabled:opacity-40"
        >
          <RefreshCw className={cn("h-3.5 w-3.5", busy === "load" && "animate-spin")} /> 刷新
        </button>
        <button
          type="button"
          disabled={actionsLocked}
          title={!actionGate.canAct ? actionGate.blockHint : undefined}
          onClick={() => void refreshCloudModels()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-1.5 text-[12.5px] font-medium transition hover:bg-secondary disabled:opacity-40"
        >
          <Cloud className="h-3.5 w-3.5" /> 刷新云模型
        </button>
        <details className="inline-flex items-center">
          <summary className="cursor-pointer list-none rounded-lg border border-border bg-surface px-3 py-1.5 text-[12.5px] font-medium text-muted-foreground transition hover:bg-secondary hover:text-foreground">
            高级
          </summary>
          <button
            type="button"
            disabled={actionsLocked}
            title={!actionGate.canAct ? actionGate.blockHint : undefined}
            onClick={() => void syncWorkbench()}
            className="ml-1.5 inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-1.5 text-[12.5px] font-medium transition hover:bg-secondary disabled:opacity-40"
          >
            <Zap className="h-3.5 w-3.5" /> 同步到终端工具
          </button>
        </details>
        <button
          type="button"
          disabled={actionsLocked}
          title={!actionGate.canAct ? actionGate.blockHint : undefined}
          onClick={() => void openPricingManager()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-1.5 text-[12.5px] font-medium transition hover:bg-secondary disabled:opacity-40"
        >
          <span className="text-[13px]">$</span> 模型单价
        </button>
      </div>

      <section
        className="grid gap-3 rounded-xl border border-border bg-muted/10 p-3 sm:grid-cols-[1.2fr_1fr_1fr_auto] sm:items-end"
        data-testid="agent-model-guardrails"
      >
        <label className="grid gap-1 text-[11px] text-muted-foreground">
          Auto 通道路由
          <select
            value={modelRouteLock}
            onChange={(event) =>
              setModelRouteLock(event.target.value as "auto" | "local" | "cloud")
            }
            className="h-8 rounded-md border border-border bg-surface px-2 text-[12px] text-foreground"
          >
            <option value="auto">按任务自动选择</option>
            <option value="local">只用本地模型</option>
            <option value="cloud">只用云模型</option>
          </select>
        </label>
        <label className="grid gap-1 text-[11px] text-muted-foreground">
          单回合 token 上限
          <input
            type="number"
            min="0"
            step="1000"
            value={agentTurnTokenLimit}
            onChange={(event) => setAgentTurnTokenLimit(event.target.value)}
            className="h-8 rounded-md border border-border bg-surface px-2 text-[12px] text-foreground"
            placeholder="0 = 不限制"
          />
        </label>
        <label className="grid gap-1 text-[11px] text-muted-foreground">
          单回合费用上限（USD）
          <input
            type="number"
            min="0"
            step="0.01"
            value={agentTurnCostLimitUsd}
            onChange={(event) => setAgentTurnCostLimitUsd(event.target.value)}
            className="h-8 rounded-md border border-border bg-surface px-2 text-[12px] text-foreground"
            placeholder="0 = 不限制"
          />
        </label>
        <button
          type="button"
          disabled={actionsLocked}
          onClick={() => void saveAgentGuardrails()}
          className="h-8 rounded-md border border-primary/30 bg-primary/10 px-3 text-[11px] font-semibold text-primary hover:bg-primary/15 disabled:opacity-40"
        >
          保存护栏
        </button>
      </section>

      {allRowKeys.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/80 bg-muted/15 px-3 py-2">
          <span className="text-[11.5px] text-muted-foreground">
            已选 {selectedRows.size} / {allRowKeys.length}
          </span>
          <button
            type="button"
            disabled={actionsLocked}
            onClick={toggleSelectAllRows}
            className="rounded-md border border-border bg-surface px-2.5 py-1 text-[11px] font-medium hover:bg-secondary disabled:opacity-40"
          >
            {selectedRows.size === allRowKeys.length ? "取消全选" : "全选"}
          </button>
          <button
            type="button"
            disabled={actionsLocked || selectedRows.size === 0}
            onClick={() => void batchEnableSelected()}
            className="inline-flex items-center gap-1 rounded-md border border-primary/30 bg-primary/10 px-2.5 py-1 text-[11px] font-semibold text-primary hover:bg-primary/15 disabled:opacity-40"
          >
            <Zap className="h-3 w-3" /> 批量启用
          </button>
          <button
            type="button"
            disabled={actionsLocked || selectedRows.size === 0}
            onClick={() => void batchDisableSelected()}
            className="rounded-md border border-border px-2.5 py-1 text-[11px] font-medium hover:bg-secondary disabled:opacity-40"
          >
            批量停用
          </button>
          <button
            type="button"
            disabled={actionsLocked || selectedRows.size === 0}
            onClick={clearRowSelection}
            className="text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-40"
          >
            清空选择
          </button>
        </div>
      ) : null}

      <div className="page-data-table page-data-table--flat w-full overflow-x-auto rounded-xl border border-border">
        <table className="w-full min-w-full text-left text-[12px]">
          <thead className="border-b border-border bg-muted/30 text-muted-foreground">
            <tr>
              <th className="w-9 px-2 py-2">
                <input
                  type="checkbox"
                  checked={allRowKeys.length > 0 && selectedRows.size === allRowKeys.length}
                  disabled={actionsLocked || allRowKeys.length === 0}
                  onChange={toggleSelectAllRows}
                  className="h-3.5 w-3.5 rounded border-border"
                  aria-label="全选"
                />
              </th>
              <th className="col-type px-3 py-2 font-medium">类型</th>
              <th className="col-name px-3 py-2 font-medium">名称</th>
              <th className="col-endpoint px-3 py-2 font-medium">端点</th>
              <th className="col-model px-3 py-2 font-medium">可用模型</th>
              <th className="col-key px-3 py-2 font-medium">Key</th>
              <th className="col-status w-12 px-2 py-2 text-center font-medium">状态</th>
              <th className="col-action px-3 py-2 text-right font-medium">操作</th>
            </tr>
          </thead>
          <tbody>
            {providers.map((p) => (
              <tr key={p.id} className="border-b border-border/60 last:border-0">
                <td className="px-2 py-2.5 align-top">
                  <input
                    type="checkbox"
                    checked={selectedRows.has(rowKeyCloud(p.id))}
                    disabled={actionsLocked}
                    onChange={() => toggleRowSelection(rowKeyCloud(p.id))}
                    className="h-3.5 w-3.5 rounded border-border"
                    aria-label={`选择 ${p.name}`}
                  />
                </td>
                <td className="col-type px-3 py-2.5 align-top">
                  <span className="inline-flex rounded-md bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                    云
                  </span>
                </td>
                <td className="col-name px-3 py-2.5 align-top">
                  <div className="space-y-0.5">
                    <div className="font-medium text-foreground">{p.name}</div>
                    <div className="font-mono text-[10px] text-muted-foreground">{p.id}</div>
                  </div>
                </td>
                <td className="col-endpoint px-3 py-2.5 align-top font-mono text-[10px] text-muted-foreground">
                  <div className="cell-overflow break-all" title={p.baseUrl || "—"}>
                    {p.baseUrl || "—"}
                  </div>
                </td>
                <td className="col-model px-3 py-2.5 align-top font-mono text-[10px] text-foreground">
                  <div
                    className="cell-overflow"
                    title={p.models.length ? p.models.join(", ") : "—"}
                  >
                    {p.models.length ? p.models.join(", ") : "—"}
                  </div>
                </td>
                <td className="col-key px-3 py-2.5 align-top text-muted-foreground">
                  <div className="cell-1line">{p.hasApiKey ? p.apiKeyPreview : "未配置"}</div>
                </td>
                <td className="col-status px-2 py-2.5 align-middle text-center">
                  <ChatEnableStatus enabled={cloudChatEnabledSet.has(p.id)} />
                </td>
                <td className="col-action px-3 py-2.5 align-top text-right">
                  <div className="inline-flex gap-1">
                    <button
                      type="button"
                      disabled={actionsLocked}
                      onClick={() => openCloudEdit(p)}
                      className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] font-medium hover:bg-secondary disabled:opacity-40"
                    >
                      <Pencil className="h-3 w-3" /> 修改
                    </button>
                    <button
                      type="button"
                      disabled={actionsLocked || cloudChatEnabledSet.has(p.id)}
                      title={cloudChatEnabledSet.has(p.id) ? "请先批量停用" : undefined}
                      onClick={() => void deleteCloudProvider(p)}
                      className="inline-flex items-center gap-1 rounded-md border border-destructive/30 px-2 py-1 text-[11px] font-medium text-destructive hover:bg-destructive/10 disabled:opacity-40"
                    >
                      <Trash2 className="h-3 w-3" /> 删除
                    </button>
                  </div>
                </td>
              </tr>
            ))}
            {localModelCatalog
              .filter((model) => !isEmbeddingModelId(model))
              .map((model) => (
                <tr key={model} className="border-t border-border/60 bg-secondary/5">
                  <td className="px-2 py-2.5 align-top">
                    <input
                      type="checkbox"
                      checked={selectedRows.has(rowKeyLocal(model))}
                      disabled={actionsLocked}
                      onChange={() => toggleRowSelection(rowKeyLocal(model))}
                      className="h-3.5 w-3.5 rounded border-border"
                      aria-label={`选择 ${model}`}
                    />
                  </td>
                  <td className="col-type px-3 py-2.5 align-top">
                    <span className="inline-flex rounded-md bg-success/10 px-1.5 py-0.5 text-[10px] font-semibold text-success">
                      本地
                    </span>
                  </td>
                  <td className="col-name px-3 py-2.5 align-top">
                    <span className="font-mono text-[11px] text-foreground">{model}</span>
                    <LocalCapTags modelId={model} />
                  </td>
                  <td className="col-endpoint px-3 py-2.5 align-top font-mono text-[10px] text-muted-foreground">
                    <div className="cell-overflow break-all" title={ollamaBase}>
                      {ollamaBase}
                    </div>
                  </td>
                  <td className="col-model px-3 py-2.5 align-top text-[10px] text-muted-foreground">
                    Ollama
                  </td>
                  <td className="col-key px-3 py-2.5 align-top text-[10px] text-muted-foreground">
                    —
                  </td>
                  <td className="col-status px-2 py-2.5 align-middle text-center">
                    <ChatEnableStatus enabled={localChatEnabledSet.has(model)} />
                  </td>
                  <td className="col-action px-3 py-2.5 align-top text-right">
                    <div className="inline-flex gap-1">
                      <button
                        type="button"
                        disabled={actionsLocked || localChatEnabledSet.has(model)}
                        title={localChatEnabledSet.has(model) ? "请先批量停用" : undefined}
                        onClick={() => void removeLocalModel(model)}
                        className="inline-flex items-center gap-1 rounded-md border border-destructive/30 px-2 py-1 text-[11px] font-medium text-destructive hover:bg-destructive/10 disabled:opacity-40"
                      >
                        <Trash2 className="h-3 w-3" /> 删除
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>

      <PricingManagerDrawer
        open={showPricingManager}
        pricingEntries={pricingEntries}
        busy={busy}
        onClose={() => setShowPricingManager(false)}
        onEntriesChange={(updater) => setPricingEntries(updater)}
        onSave={() => void savePricingEntries()}
        onFillDefault={() => void fillDefaultPricing()}
      />

      <CloudProviderDrawer
        drawer={drawer}
        cloudForm={cloudForm}
        editingProviderId={editingProviderId}
        prevApiKeyPreview={prevApiKeyPreview}
        fetchingModels={fetchingModels}
        fetchModelsError={fetchModelsError}
        busy={busy}
        providerOptions={providerOptions}
        providerCustomOpen={providerCustomOpen}
        onClose={closeDrawer}
        onFormChange={(patch) => setCloudForm((f) => ({ ...f, ...patch }))}
        onFetchModels={() => void handleFetchModels()}
        onSave={() => void saveCloudProvider()}
        onToggleCustom={(open) => setProviderCustomOpen(open)}
        onSelectPreset={(name) => {
          const match = providerOptions.find((p) => p.name === name);
          setCloudForm((f) => ({ ...f, name }));
          setProviderCustomOpen(false);
          const defaultCur = match?.defaultCurrency || "USD";
          if (match?.defaultEndpoint) {
            setCloudForm((f) => ({
              ...f,
              name,
              endpoint: match.defaultEndpoint!,
              inputPrice:
                typeof match.defaultInputPrice === "number" ? String(match.defaultInputPrice) : "",
              outputPrice:
                typeof match.defaultOutputPrice === "number"
                  ? String(match.defaultOutputPrice)
                  : "",
              currency: defaultCur,
            }));
          } else {
            setCloudForm((f) => ({
              ...f,
              name,
              endpoint: "",
              inputPrice:
                typeof match?.defaultInputPrice === "number" ? String(match.defaultInputPrice) : "",
              outputPrice:
                typeof match?.defaultOutputPrice === "number"
                  ? String(match.defaultOutputPrice)
                  : "",
              currency: defaultCur,
            }));
          }
        }}
      />
      <LocalModelDrawer
        drawer={drawer}
        ollamaBase={ollamaBase}
        localTest={localTest}
        localPick={localPick}
        localModelCatalog={localModelCatalog}
        localCatalogSet={localCatalogSet}
        busy={busy}
        onClose={closeDrawer}
        onOllamaBaseChange={(val) => {
          setOllamaBase(val);
          setLocalTest({ status: "idle", message: "", discovered: [] });
        }}
        onTestConnection={() => void testLocalConnection()}
        onTogglePick={(model) => toggleLocalPick(model)}
        onSelectAllPick={() => selectAllLocalPick()}
        onClearPick={() => setLocalPick(new Set())}
        onFinish={() => void finishLocalDrawer()}
      />

      <AlertDialog
        open={confirmDelete !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除</AlertDialogTitle>
            <AlertDialogDescription>
              确定删除{confirmDelete?.type === "cloud" ? "云模型" : "本地模型"}「
              {confirmDelete?.name}」？此操作不可撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const item = confirmDelete;
                setConfirmDelete(null);
                if (!item) return;
                if (item.type === "cloud") void deleteCloudProviderAction(item.id, item.name);
                else void deleteLocalModelAction(item.id);
              }}
            >
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function ChatEnableStatus({ enabled }: { enabled: boolean }) {
  const label = enabled ? "已启用（聊天可选）" : "未启用（聊天不可选）";
  if (!enabled) {
    return (
      <span
        title={label}
        aria-label={label}
        className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-muted/50 text-muted-foreground/55"
      >
        <Circle className="h-3.5 w-3.5" strokeWidth={2} />
      </span>
    );
  }
  return (
    <span
      title={label}
      aria-label={label}
      className="inline-flex h-6 w-6 items-center justify-center"
    >
      <span className="h-2.5 w-2.5 rounded-full bg-success ring-2 ring-success/25" />
    </span>
  );
}

/** @deprecated 使用 ModelsConnectionsPanel */
export function CloudProvidersPanel(props: Props) {
  return <ModelsConnectionsPanel {...props} />;
}
