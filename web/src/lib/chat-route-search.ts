/** TanStack Router 要求 `/` 路由 search 字段完整声明 */
export type ChatRouteSearch = {
  session: string | undefined;
  new: boolean | undefined;
  /** 恢复 ~/.claude/projects/*.jsonl 中的 Claude CLI 会话 ID */
  claudeResume: string | undefined;
  graphView?: GraphView;
};

const GRAPH_VIEWS = [
  "graph",
  "status",
  "completed",
  "in-progress",
  "pending",
  "optimizable",
] as const;
export type GraphView = (typeof GRAPH_VIEWS)[number];

export function parseGraphView(value: unknown): GraphView | undefined {
  return GRAPH_VIEWS.find((view) => view === value);
}

export const EMPTY_CHAT_SEARCH: ChatRouteSearch = {
  session: undefined,
  new: undefined,
  claudeResume: undefined,
};

export function chatRouteSearch(opts?: {
  session?: string;
  new?: boolean;
  claudeResume?: string;
}): ChatRouteSearch {
  return {
    session: opts?.session,
    new: opts?.new,
    claudeResume: opts?.claudeResume,
  };
}
