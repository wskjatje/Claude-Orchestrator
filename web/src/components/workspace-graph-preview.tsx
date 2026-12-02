import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  Download,
  GitBranch,
  LocateFixed,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { DataSet, Edge, Network, Node } from "vis-network/standalone";
import { toast } from "sonner";
import { useDesktopReady } from "@/hooks/desktop-ready";
import { getDesktop } from "@/lib/desktop-api";
import { parseGraphView, type GraphView } from "@/lib/chat-route-search";
import type {
  GraphifyGraphNode,
  GraphifyNodeDetail,
  GraphifyNodeKind,
  GraphifyNodeStatus,
  GraphifyPreviewGraph,
} from "@/types/desktop";
import { layoutProjectGraph } from "@/lib/project-graph-layout";
import "./workspace-graph-preview.css";

const KINDS: Record<GraphifyNodeKind, { label: string; color: string }> = {
  directory: { label: "目录", color: "#d3adff" },
  file: { label: "文件", color: "#63d9fb" },
  class: { label: "类型", color: "#edc477" },
  callable: { label: "可调用项", color: "#68eece" },
  symbol: { label: "代码符号", color: "#8da9fc" },
  external: { label: "来源未定位", color: "#75829f" },
};
const STATUSES: Record<GraphifyNodeStatus, { label: string; color: string }> = {
  completed: { label: "已完成", color: "#48e2a1" },
  "in-progress": { label: "进行中", color: "#58a6ff" },
  pending: { label: "待处理", color: "#a0aec8" },
  optimizable: { label: "可优化", color: "#fcb759" },
};
const RELATIONS: Record<string, [string, string]> = {
  calls: ["调用", "被调用"],
  indirect_call: ["间接调用", "被间接调用"],
  contains: ["包含", "隶属于"],
  defines: ["定义", "由其定义"],
  method: ["声明方法", "方法所属"],
  imports: ["导入", "被导入"],
  imports_from: ["从其导入", "被用于导入"],
  dynamic_import: ["动态导入", "被动态导入"],
  references: ["引用", "被引用"],
  uses: ["使用", "被使用"],
  inherits: ["继承", "被继承"],
  re_exports: ["重新导出", "被重新导出"],
  rationale_for: ["说明其设计依据", "设计依据"],
};
const CONFIDENCE = { EXTRACTED: "源码提取", INFERRED: "索引推断", AMBIGUOUS: "待确认" };
const CAPABILITY_RELATIONS = new Set([
  "calls",
  "method",
  "defines",
  "contains",
  "re_exports",
  "inherits",
]);
const CONTRACT_LABELS: Record<string, string> = {
  FUNCTION: "执行入口",
  RETURN_TYPES: "返回类型",
  RETURN_NAMES: "返回名称",
  CATEGORY: "所属分类",
  OUTPUT_NODE: "输出节点声明",
};
type Detail = GraphifyNodeDetail;
type Scene = { network: Network; nodes: DataSet<Node>; edges: DataSet<Edge> };

function relationLabel(relation: string, direction: "incoming" | "outgoing" | "internal") {
  return (
    RELATIONS[relation]?.[direction === "incoming" ? 1 : 0] ??
    (direction === "incoming" ? "来自" : "关联到")
  );
}

function kindDot(node: GraphifyGraphNode) {
  return node.status ? STATUSES[node.status].color : KINDS[node.kind].color;
}

export function WorkspaceGraphPreview({
  view,
  onStatusFilterChange,
}: {
  view: GraphView;
  onStatusFilterChange: (status: Exclude<GraphView, "graph">) => void;
}) {
  const desktopReady = useDesktopReady();
  const request = useMemo(
    () =>
      ({
        variant: view === "graph" ? "graph" : "status",
        status: view === "graph" || view === "status" ? undefined : view,
      }) as const,
    [view],
  );
  const [graph, setGraph] = useState<GraphifyPreviewGraph | null>(null);
  const [revision, setRevision] = useState<string>();
  const [updating, setUpdating] = useState(false);
  const [updatedAt, setUpdatedAt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<GraphifyGraphNode[] | null>(null);
  const [selected, setSelected] = useState<GraphifyGraphNode | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string>();
  const [scopeId, setScopeId] = useState<string>();
  const [names, setNames] = useState<Record<string, string>>({});
  const [showChinese, setShowChinese] = useState(true);
  const [naming, setNaming] = useState(false);
  const [namingStatus, setNamingStatus] = useState("");
  const nameJob = useRef(0);
  const namedRevision = useRef<string | undefined>(undefined);
  const [section, setSection] = useState<"search" | "details">("search");
  const refresh = useRef<() => void>(() => {});
  const currentWorkspace = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!desktopReady) return;
    const api = getDesktop();
    if (!api?.graphifyPreview) {
      setError("本机连接服务未提供图谱预览");
      return;
    }
    let lastRevision: string | undefined;
    let generation = 0;
    const read = async () => {
      const replyGeneration = ++generation;
      try {
        const reply = await api.graphifyPreview!({
          ...request,
          version: lastRevision,
          focusId,
          scopeId,
        });
        if (replyGeneration !== generation) return;
        if (reply.workspace && currentWorkspace.current !== reply.workspace) {
          if (currentWorkspace.current) {
            setGraph(null);
            setSelected(null);
            setFocusId(undefined);
            setScopeId(undefined);
            setNames({});
          }
          currentWorkspace.current = reply.workspace;
        }
        setUpdating(Boolean(reply.updating));
        setMissing(Boolean(reply.missing));
        setUpdatedAt(reply.updatedAt ?? 0);
        setError(reply.ok ? (reply.updateError ?? null) : reply.error || "图谱读取失败");
        if (reply.graph) {
          if (namedRevision.current && namedRevision.current !== reply.indexRevision) {
            nameJob.current++;
            setNaming(false);
            setNamingStatus("");
            setNames({});
          }
          namedRevision.current = reply.indexRevision;
          lastRevision = reply.version;
          setRevision(reply.version);
          setGraph(reply.graph);
        } else if (reply.missing) {
          lastRevision = undefined;
          setRevision(undefined);
          setGraph(null);
        }
      } catch (err) {
        if (replyGeneration === generation)
          setError(err instanceof Error ? err.message : String(err));
      }
    };
    refresh.current = () => void read();
    void read();
    const offGraph = api.onGraphifyChanged?.(({ workspace }) => {
      if (!currentWorkspace.current || workspace === currentWorkspace.current) void read();
    });
    const offWorkspace = api.onWorkspaceChanged?.(() => {
      currentWorkspace.current = undefined;
      namedRevision.current = undefined;
      lastRevision = undefined;
      setGraph(null);
      setSelected(null);
      setFocusId(undefined);
      setScopeId(undefined);
      setNames({});
      nameJob.current++;
      setNaming(false);
      setNamingStatus("");
      void read();
    });
    const interval = window.setInterval(() => void read(), 8_000);
    return () => {
      generation++;
      refresh.current = () => {};
      clearInterval(interval);
      offGraph?.();
      offWorkspace?.();
    };
  }, [desktopReady, focusId, request, scopeId]);

  useEffect(() => {
    if (!desktopReady || !query.trim()) return;
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const reply = await getDesktop()?.graphifyPreview?.({ ...request, query });
        if (active && reply?.matches) setMatches(reply.matches);
        else if (active && !reply?.updating) setMatches([]);
      } catch {
        if (active) setMatches([]);
      }
    }, 150);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [desktopReady, query, request, revision, updating]);

  const selectedId = selected?.id;
  useEffect(() => {
    if (!desktopReady || !selectedId) return;
    let active = true;
    void getDesktop()
      ?.graphifyPreview?.({ ...request, nodeId: selectedId })
      .then((reply) => {
        if (!active || (reply.updating && !("detail" in reply))) return;
        setDetail(reply.detail ?? null);
        setDetailError(
          reply.ok
            ? reply.detail
              ? null
              : "当前索引中找不到此节点"
            : reply.error || "节点详情读取失败",
        );
      })
      .catch((err) => {
        if (active) setDetailError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [desktopReady, request, revision, selectedId, updating]);

  const pick = useCallback(
    (node: GraphifyGraphNode, reveal = false) => {
      if (selectedId !== node.id) setDetailError(null);
      setSelected(node);
      setSection("details");
      if (
        reveal &&
        node.kind !== "directory" &&
        !graph?.nodes.some((entry) => entry.id === node.id)
      )
        setFocusId(node.id);
    },
    [graph, selectedId],
  );

  const rebuild = async (exportHtml = false) => {
    setUpdating(true);
    setError(null);
    try {
      const reply = await getDesktop()?.buildGraph?.({ exportHtml });
      if (!reply?.ok) setError(reply?.error || "无法更新图谱");
      else if (exportHtml && reply.graphHtml) toast.success("已导出图谱网页");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUpdating(false);
      refresh.current();
    }
  };

  const visibleDetail = detail?.node.id === selectedId ? detail : null;
  const candidates = useMemo(
    () => [
      ...new Set([
        ...(selectedId ? [selectedId] : []),
        ...(graph?.scope ? [graph.scope.id] : []),
        ...(matches ?? []).map((node) => node.id),
        ...(visibleDetail?.relations ?? []).map((row) => row.target.id),
        ...(visibleDetail?.examples ?? []).map((node) => node.id),
        ...(graph?.nodes ?? []).map((node) => node.id),
      ]),
    ],
    [graph, matches, selectedId, visibleDetail],
  );
  const displayName = useCallback(
    (node: GraphifyGraphNode) =>
      showChinese ? (names[node.id] ?? node.chineseLabel ?? node.label) : node.label,
    [names, showChinese],
  );

  useEffect(() => {
    const lookup = getDesktop()?.graphifyLabels;
    if (!desktopReady || !lookup || !candidates.length || !currentWorkspace.current) return;
    const workspace = currentWorkspace.current;
    let active = true;
    void (async () => {
      for (let offset = 0; active && offset < candidates.length; offset += 30) {
        const reply = await lookup({ workspace, ids: candidates.slice(offset, offset + 30) });
        if (
          active &&
          currentWorkspace.current === workspace &&
          reply.names &&
          Object.keys(reply.names).length
        ) {
          setNames((previous) => ({ ...previous, ...reply.names }));
        }
      }
    })().catch(() => {});
    return () => {
      active = false;
    };
  }, [candidates, desktopReady]);

  const generateNames = async () => {
    const lookup = getDesktop()?.graphifyLabels;
    const workspace = currentWorkspace.current;
    if (!lookup || !workspace || !candidates.length) return;
    if (naming) {
      nameJob.current++;
      setNaming(false);
      setNamingStatus("已停止继续命名");
      return;
    }
    const job = ++nameJob.current;
    setShowChinese(true);
    setNaming(true);
    setNamingStatus("正在生成当前视图的中文名称…");
    let model: string | undefined;
    try {
      for (let offset = 0; offset < candidates.length && nameJob.current === job; offset += 16) {
        const reply = await lookup({
          workspace,
          ids: candidates.slice(offset, offset + 16),
          generate: true,
        });
        if (nameJob.current !== job || currentWorkspace.current !== workspace) return;
        if (!reply.ok) throw new Error(reply.error || "图谱中文命名失败");
        if (reply.names) setNames((previous) => ({ ...previous, ...reply.names }));
        model = reply.model ?? model;
        setNamingStatus(
          `已处理 ${Math.min(offset + 16, candidates.length)} / ${candidates.length} 个${model ? ` · ${model}` : ""}`,
        );
      }
    } catch (err) {
      if (nameJob.current === job)
        setNamingStatus(err instanceof Error ? err.message : String(err));
    } finally {
      if (nameJob.current === job) setNaming(false);
    }
  };

  const listedNodes = query.trim()
    ? [
        ...new Map(
          [
            ...(graph?.nodes ?? []).filter((node) =>
              `${node.chineseLabel ?? ""} ${names[node.id] ?? ""}`.includes(query.trim()),
            ),
            ...(matches ?? []),
          ].map((node) => [node.id, node]),
        ).values(),
      ].slice(0, 24)
    : (graph?.nodes.slice(0, 30) ?? []);
  return (
    <main className="project-graph" aria-label="项目图谱页面">
      <header className="project-graph-header">
        <div className="project-graph-heading">
          <span className="project-graph-mark">
            <GitBranch size={17} aria-hidden />
          </span>
          <h1>{view === "graph" ? "项目图谱" : "项目状态图谱"}</h1>
        </div>
        <div
          className="project-graph-sync"
          aria-live="polite"
          title={
            updatedAt ? `更新于 ${new Date(updatedAt).toLocaleTimeString("zh-CN")}` : undefined
          }
        >
          <i data-updating={updating} data-error={Boolean(error)} />
          {updating ? "正在更新" : error ? "更新异常" : graph ? "自动更新" : "等待索引"}
        </div>
        <div className="project-graph-actions">
          {view !== "graph" && (
            <select
              aria-label="筛选节点状态"
              value={view}
              onChange={(event) => {
                const value = parseGraphView(event.currentTarget.value);
                if (value && value !== "graph") onStatusFilterChange(value);
              }}
              className="rounded-md border border-border bg-background px-2 py-1 text-xs"
            >
              <option value="status">全部状态</option>
              {Object.entries(STATUSES).map(([status, { label }]) => (
                <option key={status} value={status}>
                  {label}
                </option>
              ))}
            </select>
          )}
          {graph && view === "graph" ? (
            <button
              type="button"
              disabled={updating || !desktopReady}
              onClick={() => void rebuild(true)}
              aria-label="导出图谱网页"
              title="导出图谱网页"
            >
              <Download size={15} aria-hidden />
              <span>导出</span>
            </button>
          ) : null}
          <button
            type="button"
            disabled={updating || !desktopReady}
            onClick={() => void rebuild()}
            aria-label={missing ? "构建图谱" : "更新图谱"}
          >
            <RefreshCw size={15} className={updating ? "animate-spin" : ""} aria-hidden />
            <span>{missing ? "构建" : "更新"}</span>
          </button>
        </div>
      </header>
      {error ? (
        <p className="project-graph-error" role="status">
          {error}
          {graph ? "。已保留最近一次可用图谱。" : ""}
        </p>
      ) : null}
      <div className="project-graph-layout" data-section={section}>
        {graph?.nodes.length ? (
          <GraphCanvas
            graph={graph}
            selectedId={selectedId}
            selectNode={(node) => pick(node)}
            displayName={displayName}
            colorByStatus={view !== "graph"}
          />
        ) : (
          <div className="project-graph-empty">
            {graph
              ? "当前视图没有节点"
              : missing && !updating
                ? "构建后即可浏览代码关系"
                : error
                  ? "暂时无法显示图谱"
                  : "正在读取工作区图谱…"}
          </div>
        )}
        <div className="project-graph-viewbar">
          <span>
            {focusId
              ? "邻接视图"
              : graph?.scope
                ? displayName(graph.scope)
                : graph?.grouped
                  ? `目录分组 · ${graph.nodes.length} 组`
                  : "项目全图"}
            {request.status ? ` · ${STATUSES[request.status].label}` : ""}
          </span>
          {focusId || scopeId ? (
            <button
              type="button"
              onClick={() => {
                setFocusId(undefined);
                setScopeId(undefined);
              }}
            >
              返回全图
            </button>
          ) : null}
        </div>
        <nav className="project-graph-narrow-nav" aria-label="图谱面板">
          <button
            type="button"
            aria-pressed={section === "search"}
            onClick={() => setSection("search")}
          >
            搜索节点
          </button>
          <button
            type="button"
            aria-pressed={section === "details"}
            onClick={() => setSection("details")}
          >
            节点详情
          </button>
        </nav>
        <aside className="project-graph-panel project-graph-search" aria-label="搜索节点">
          <label className="project-graph-search-input">
            <Search size={15} aria-hidden />
            <input
              aria-label="搜索图谱"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setMatches(null);
              }}
              placeholder="搜索节点或文件"
            />
          </label>
          <div className="project-graph-name-actions">
            <button
              type="button"
              disabled={!candidates.length || !desktopReady}
              onClick={() => void generateNames()}
            >
              {naming ? "停止命名" : "生成中文名称"}
            </button>
            <button
              type="button"
              aria-pressed={showChinese}
              onClick={() => setShowChinese((value) => !value)}
            >
              {showChinese ? "中文优先" : "显示原名"}
            </button>
          </div>
          {namingStatus ? (
            <p className="project-graph-muted" role="status">
              {namingStatus}
            </p>
          ) : null}
          <p className="project-graph-label">
            {query.trim() ? "搜索结果" : graph?.grouped ? "工作区目录" : "图谱节点"}
          </p>
          <div className="project-graph-results">
            {listedNodes.map((node) => (
              <button
                type="button"
                key={node.id}
                onClick={() => pick(node, true)}
                aria-pressed={selectedId === node.id}
                title={node.file || node.label}
              >
                <i style={{ background: kindDot(node) }} />
                <span>{displayName(node)}</span>
                {node.count ? <small>{node.count.toLocaleString("zh-CN")}</small> : null}
              </button>
            ))}
            {query.trim() && !listedNodes.length ? (
              <p className="project-graph-muted">{matches ? "未找到匹配节点" : "正在搜索…"}</p>
            ) : null}
          </div>
        </aside>
        <aside className="project-graph-panel project-graph-details" aria-label="节点详情">
          {selected ? (
            <>
              <div className="project-graph-detail-heading">
                <span className="project-graph-label">{KINDS[selected.kind].label}</span>
                <button
                  type="button"
                  title="清除节点选择"
                  aria-label="清除节点选择"
                  onClick={() => {
                    setSelected(null);
                    setSection("search");
                  }}
                >
                  <X size={15} aria-hidden />
                </button>
              </div>
              <h2>{displayName(selected)}</h2>
              {displayName(selected) !== selected.label ? (
                <p className="project-graph-source">原名 {selected.label}</p>
              ) : null}
              {selected.file ? (
                <p className="project-graph-source">
                  {selected.file}
                  {selected.line ? ` · 第 ${selected.line} 行` : ""}
                </p>
              ) : null}
              {visibleDetail ? (
                <NodeDetails
                  detail={visibleDetail}
                  displayName={displayName}
                  onSelect={(node) => pick(node, true)}
                  onFocus={() => {
                    if (selected.kind === "directory") {
                      setScopeId(selected.id);
                      setFocusId(undefined);
                    } else setFocusId(selected.id);
                  }}
                />
              ) : (
                <p className="project-graph-muted">{detailError ?? "正在读取节点证据…"}</p>
              )}
            </>
          ) : (
            <>
              <span className="project-graph-label">工作区概览</span>
              <h2>节点与依赖关系</h2>
              <div className="project-graph-stats">
                <div>
                  <strong>{graph?.totalNodes.toLocaleString("zh-CN") ?? "—"}</strong>
                  <span>节点</span>
                </div>
                <div>
                  <strong>{graph?.totalEdges.toLocaleString("zh-CN") ?? "—"}</strong>
                  <span>索引关系</span>
                </div>
              </div>
              <p className="project-graph-muted">
                选择一个节点，即可查看它的能力、调用方向和源码证据。
              </p>
              {graph && graph.nodeCount > graph.nodes.length && !graph.grouped ? (
                <p className="project-graph-muted">
                  当前显示 {graph.nodes.length} 个节点，可用搜索定位其余节点。
                </p>
              ) : null}
              {graph?.edgeLimitReached ? (
                <p className="project-graph-muted">
                  已显示 {graph.edges.length.toLocaleString("zh-CN")}{" "}
                  条连线，节点详情仍可查看索引中的直接关系。
                </p>
              ) : null}
            </>
          )}
        </aside>
        <div className="project-graph-legend" aria-label="节点图例">
          {Object.entries(view === "graph" ? KINDS : STATUSES)
            .filter(([key]) => key !== "external")
            .map(([key, item]) => (
              <span key={key}>
                <i style={{ background: item.color }} />
                {item.label}
              </span>
            ))}
        </div>
      </div>
    </main>
  );
}

function NodeDetails({
  detail,
  onSelect,
  onFocus,
  displayName,
}: {
  detail: Detail;
  onSelect: (node: GraphifyGraphNode) => void;
  onFocus: () => void;
  displayName: (node: GraphifyGraphNode) => string;
}) {
  const outgoing = detail.counts
    .filter((item) => item.direction === "outgoing")
    .reduce((sum, item) => sum + item.count, 0);
  const incoming = detail.counts
    .filter((item) => item.direction === "incoming")
    .reduce((sum, item) => sum + item.count, 0);
  const capabilities = detail.counts.filter(
    (item) => item.direction !== "incoming" && CAPABILITY_RELATIONS.has(item.relation),
  );
  const inventory = Object.entries(detail.kinds)
    .map(([kind, count]) => `${count} 个${KINDS[kind as GraphifyNodeKind].label}`)
    .join("、");
  const original = detail.documentation || detail.node.description;
  return (
    <>
      <section className="project-graph-detail-section">
        <h3>节点能力</h3>
        {detail.node.kind === "directory" ? (
          <p>目录中已索引 {inventory}。</p>
        ) : detail.node.kind === "callable" ? (
          <p>源码中识别到一个可调用入口。</p>
        ) : detail.signature ? (
          <p>已定位源码声明。</p>
        ) : null}
        {capabilities.length ? (
          <ul>
            {capabilities.map((item) => {
              const examples = [
                ...new Set(
                  detail.relations
                    .filter(
                      (row) =>
                        row.direction === item.direction &&
                        row.relation === item.relation &&
                        row.confidence === "EXTRACTED",
                    )
                    .map((row) => displayName(row.target)),
                ),
              ].slice(0, 3);
              return (
                <li key={`${item.direction}:${item.relation}`}>
                  {item.direction === "internal" ? "内部" : ""}
                  {relationLabel(item.relation, "outgoing")}
                  {examples.length ? ` ${examples.join("、")}` : ""} · {item.count} 条索引关系
                </li>
              );
            })}
          </ul>
        ) : null}
        {detail.signature ? (
          <code className="project-graph-signature">{detail.signature}</code>
        ) : null}
        {detail.contract?.length ? (
          <dl className="project-graph-doc" aria-label="源码接口字段">
            {detail.contract.map((field) => (
              <div key={field.name}>
                <dt>
                  {CONTRACT_LABELS[field.name] ?? "源码字段"} <code>{field.name}</code>
                </dt>
                <dd>
                  <code>{field.value}</code>
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
        {original ? (
          /\p{Script=Han}/u.test(original) ? (
            <p className="project-graph-doc">
              源码或索引说明
              <br />
              {original}
            </p>
          ) : (
            <details className="project-graph-doc">
              <summary>查看说明原文</summary>
              {original}
            </details>
          )
        ) : null}
        {detail.node.kind !== "directory" &&
        detail.node.kind !== "callable" &&
        !capabilities.length &&
        !detail.signature &&
        !detail.node.description ? (
          <p>现有索引未提供足够的能力证据。</p>
        ) : null}
        {detail.examples.length ? (
          <div className="project-graph-examples">
            {detail.examples.map((node) => (
              <button key={node.id} type="button" title={node.file} onClick={() => onSelect(node)}>
                {displayName(node)}
              </button>
            ))}
          </div>
        ) : null}
      </section>
      <section className="project-graph-detail-section">
        <div className="project-graph-detail-heading">
          <h3>图谱关系说明</h3>
          <button type="button" onClick={onFocus}>
            {detail.node.kind === "directory" ? "展开目录" : "查看邻接图"}
          </button>
        </div>
        <div className="project-graph-stats">
          <div>
            <strong>{outgoing}</strong>
            <span>指向其他节点</span>
          </div>
          <div>
            <strong>{incoming}</strong>
            <span>来自其他节点</span>
          </div>
          {detail.internal ? (
            <div>
              <strong>{detail.internal}</strong>
              <span>内部关系</span>
            </div>
          ) : null}
        </div>
        {detail.relations.length ? (
          <div className="project-graph-relations">
            {detail.relations.map((item, i) => (
              <button
                type="button"
                key={`${item.direction}:${item.relation}:${item.target.id}:${i}`}
                onClick={() => onSelect(item.target)}
              >
                {item.direction === "outgoing" ? (
                  <ArrowUpRight size={14} aria-hidden />
                ) : (
                  <ArrowDownLeft size={14} aria-hidden />
                )}
                <span>
                  <small>
                    {relationLabel(item.relation, item.direction)}
                    {item.confidence ? ` · ${CONFIDENCE[item.confidence]}` : ""}
                    {item.count > 1 ? ` · ${item.count} 条` : ""}
                  </small>
                  <b>{displayName(item.target)}</b>
                </span>
                <ArrowRight size={12} aria-hidden />
              </button>
            ))}
          </div>
        ) : (
          <p>此节点暂无已索引的直接外部关系。</p>
        )}
        {detail.relationTotal > detail.relations.length ? (
          <p>
            显示 {detail.relations.length} 项，共 {detail.relationTotal} 项直接关系。
          </p>
        ) : null}
      </section>
    </>
  );
}

function GraphCanvas({
  graph,
  selectedId,
  selectNode,
  displayName,
  colorByStatus,
}: {
  graph: GraphifyPreviewGraph;
  selectedId?: string;
  selectNode: (node: GraphifyGraphNode) => void;
  displayName: (node: GraphifyGraphNode) => string;
  colorByStatus: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const [scene, setScene] = useState<Scene | null>(null);
  const [error, setError] = useState<string | null>(null);
  const onSelect = useRef(selectNode);
  const nodeMap = useRef(new Map<string, GraphifyGraphNode>());
  const directories = useRef(new Map<string, GraphifyGraphNode>());
  const layout = useMemo(() => layoutProjectGraph(graph), [graph]);
  const layoutRef = useRef(layout);
  const lastView = useRef<string>("");
  const labelsRef = useRef(displayName);
  layoutRef.current = layout;
  labelsRef.current = displayName;
  onSelect.current = selectNode;

  useEffect(() => {
    let disposed = false;
    let network: Network | null = null;
    void import("vis-network/standalone")
      .then(({ DataSet, Network }) => {
        if (disposed || !viewport.current) return;
        const nodes = new DataSet<Node>();
        const edges = new DataSet<Edge>();
        network = new Network(
          viewport.current,
          { nodes, edges },
          {
            autoResize: true,
            interaction: { hover: true, dragNodes: false, hideEdgesOnDrag: true, keyboard: false },
            layout: { improvedLayout: false },
            nodes: {
              shape: "dot",
              borderWidth: 0.6,
              font: { color: "#ccdaef", size: 12, strokeWidth: 4, strokeColor: "#0a1025" },
              shadow: { enabled: true, color: "rgba(100,180,255,.64)", size: 11, x: 0, y: 0 },
            },
            edges: {
              color: { color: "#293f6c", highlight: "#86baff", opacity: 0.57 },
              smooth: false,
              selectionWidth: 1.5,
            },
            physics: false,
          },
        );
        network.on("beforeDrawing", (ctx: CanvasRenderingContext2D) => {
          const groups = layoutRef.current.clusters;
          if (groups.length <= 1) return;
          ctx.save();
          ctx.font = "15px system-ui, sans-serif";
          ctx.textBaseline = "top";
          for (const group of groups) {
            ctx.fillStyle = `${group.color}10`;
            ctx.strokeStyle = `${group.color}52`;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.roundRect(group.x, group.y, group.width, group.height, 14);
            ctx.fill();
            ctx.stroke();
            const directory = directories.current.get(group.key);
            ctx.fillStyle = `${group.color}de`;
            ctx.fillText(
              directory ? labelsRef.current(directory) : group.label,
              group.x + 12,
              group.y + 10,
              Math.max(10, group.width - 24),
            );
          }
          ctx.restore();
        });
        network.on("selectNode", ({ nodes: chosen }) => {
          const node = nodeMap.current.get(String(chosen[0]));
          if (node) onSelect.current(node);
        });
        setScene({ network, nodes, edges });
      })
      .catch((err: unknown) => {
        if (!disposed) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      disposed = true;
      network?.destroy();
    };
  }, []);

  useEffect(() => {
    if (!scene) return;
    nodeMap.current = new Map(graph.nodes.map((node) => [node.id, node]));
    directories.current = new Map(
      graph.nodes
        .filter((node) => node.kind === "directory")
        .map((node) => [`folder:${node.path}`, node]),
    );
    const edgeIds = new Set(graph.edges.map((edge) => edge.id));
    const viewKey = graph.focusId ?? graph.scope?.id ?? "overview";
    const firstDraw =
      scene.nodes.length === 0 ||
      lastView.current !== viewKey ||
      !scene.nodes.getIds().some((id) => nodeMap.current.has(String(id)));
    lastView.current = viewKey;
    scene.edges.remove(scene.edges.getIds().filter((id) => !edgeIds.has(String(id))));
    scene.nodes.remove(scene.nodes.getIds().filter((id) => !nodeMap.current.has(String(id))));
    scene.nodes.update(
      graph.nodes.map((node) => {
        const position = layout.positions.get(node.id);
        const color = colorByStatus
          ? kindDot(node)
          : node.kind === "directory"
            ? position?.color || kindDot(node)
            : position?.cluster === "isolated"
              ? position.color
              : kindDot(node);
        const name = displayName(node);
        const shortName = name === node.label ? name.split("/").at(-1) || name : name;
        const units = Array.from(shortName);
        const maxLabel = position?.maxLabel ?? 18;
        const label =
          graph.nodes.length > 170 &&
          !node.count &&
          node.id !== selectedId &&
          (position?.importance ?? 0) < 9
            ? ""
            : units.length > maxLabel
              ? `${units.slice(0, maxLabel - 1).join("")}…`
              : shortName;
        const significance = Math.log2(1 + (position?.importance ?? 0));
        return {
          id: node.id,
          x: position?.x ?? 0,
          y: position?.y ?? 0,
          label,
          size:
            graph.focusId === node.id
              ? 19
              : node.count
                ? Math.min(18, 4 + Math.log2(node.count) * 1.3)
                : Math.min(13, 5 + significance),
          color: {
            background: color,
            border: color,
            highlight: { background: "#f4f7ff", border: color },
            hover: { background: "#f4f7ff", border: color },
          },
        };
      }),
    );
    scene.edges.update(
      graph.edges.map((edge) => {
        const within =
          layout.positions.get(edge.from)?.cluster === layout.positions.get(edge.to)?.cluster;
        return {
          id: edge.id,
          from: edge.from,
          to: edge.to,
          width: Math.min(2.3, 0.48 + Math.log2(edge.count) / 4),
          color: {
            color: within ? "#536d9d" : "#60749a",
            highlight: "#a5caff",
            opacity: within || graph.focusId ? 0.56 : 0.13,
          },
          arrows: { to: { enabled: Boolean(graph.focusId), scaleFactor: 0.47 } },
        };
      }),
    );
    if (firstDraw) scene.network.fit({ animation: false });
  }, [displayName, graph, layout, scene, selectedId, colorByStatus]);

  useEffect(() => {
    if (!scene) return;
    if (selectedId && nodeMap.current.has(selectedId)) {
      scene.network.selectNodes([selectedId]);
      scene.network.focus(selectedId, {
        animation: { duration: 330, easingFunction: "easeInOutQuad" },
      });
    } else scene.network.unselectAll();
  }, [graph, scene, selectedId]);

  return (
    <>
      <div
        ref={viewport}
        role="img"
        aria-label="工作区代码关系图"
        className="project-graph-canvas"
      />
      <button
        className="project-graph-fit"
        title="适应视图"
        aria-label="适应视图"
        type="button"
        onClick={() => scene?.network.fit({ animation: true })}
      >
        <LocateFixed size={16} aria-hidden />
      </button>
      {error ? (
        <p className="project-graph-error" role="status">
          图谱绘制失败。{error}
        </p>
      ) : null}
    </>
  );
}
