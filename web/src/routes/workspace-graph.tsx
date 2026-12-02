import { createFileRoute } from "@tanstack/react-router";
import { WorkspaceGraphPreview } from "../components/workspace-graph-preview";
import { parseGraphView } from "@/lib/chat-route-search";
import { pageTitle } from "@/lib/ui-copy";

export const Route = createFileRoute("/workspace-graph")({
  validateSearch: (search: Record<string, unknown>) => ({ view: parseGraphView(search.view) }),
  head: () => ({ meta: [{ title: pageTitle("项目图谱") }] }),
  component: GraphPage,
});

function GraphPage() {
  const view = Route.useSearch().view ?? "graph";
  const navigate = Route.useNavigate();
  return (
    <WorkspaceGraphPreview
      key={view}
      view={view}
      onStatusFilterChange={(status) => void navigate({ search: { view: status }, replace: true })}
    />
  );
}
