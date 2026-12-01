import { createFileRoute } from "@tanstack/react-router";
import { WorkspaceGraphPreview } from "../components/workspace-graph-preview";
import { parseGraphView } from "@/lib/chat-route-search";

export const Route = createFileRoute("/workspace-graph")({
  validateSearch: (search: Record<string, unknown>) => ({ view: parseGraphView(search.view) }),
  head: () => ({ meta: [{ title: "项目图谱" }] }),
  component: GraphPage,
});

function GraphPage() {
  const view = Route.useSearch().view ?? "graph";
  return <WorkspaceGraphPreview view={view} />;
}
