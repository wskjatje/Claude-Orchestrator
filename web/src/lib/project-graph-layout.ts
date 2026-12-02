import type { GraphifyGraphNode as Node, GraphifyPreviewGraph as Graph } from "../types/desktop";

type Bounds = { x: number; y: number; width: number; height: number };
type Cluster = Bounds & { key: string; label: string; color: string; count: number };
type Group = { key: string; label: string; nodes: Node[] };
type Position = {
  x: number;
  y: number;
  color: string;
  importance: number;
  cluster: string;
  maxLabel: number;
};

const COLORS = [
  "#77b7fb",
  "#56ddc7",
  "#c5a0f9",
  "#efb96f",
  "#f39cb5",
  "#a8d97c",
  "#83c8e7",
  "#b3aafa",
];
const NODE_SPACE = 113;

function colorFor(key: string) {
  const hash = Array.from(key).reduce(
    (value, character) => (Math.imul(value, 31) + character.codePointAt(0)!) >>> 0,
    0,
  );
  return key === "isolated" ? "#7f94b4" : COLORS[hash % COLORS.length];
}

function folderOf(node: Node) {
  const value =
    node.kind === "directory" ? node.path : node.file?.split("/").slice(0, -1).join("/");
  return value && value !== "." ? value.split("/").filter(Boolean) : [];
}

function groupNodes(graph: Graph, involved: Set<string>) {
  const nodes = graph.nodes.filter((node) => involved.has(node.id));
  const isolated = graph.nodes.filter((node) => !involved.has(node.id));
  const paths = nodes.map(folderOf).filter((parts) => parts.length);
  let prefix = 0;
  while (
    paths.length > 1 &&
    paths.every((parts) => parts[prefix] && parts[prefix] === paths[0][prefix])
  )
    prefix++;
  const byKey = new Map<string, Group>();
  for (const node of nodes) {
    const parts = folderOf(node);
    const branch = parts.slice(0, prefix + 1).join("/");
    const atRoot = node.path === "." || Boolean(node.file);
    const label = branch || (atRoot ? "根目录" : "来源未定位");
    const key = branch ? `folder:${branch}` : atRoot ? "root" : "unlocated";
    const group = byKey.get(key) ?? { key, label, nodes: [] };
    group.nodes.push(node);
    byKey.set(key, group);
  }
  if (isolated.length)
    byKey.set("isolated", { key: "isolated", label: "独立节点", nodes: isolated });
  return [...byKey.values()].sort(
    (a, b) =>
      Number(a.key === "isolated") - Number(b.key === "isolated") || a.key.localeCompare(b.key),
  );
}

function place(
  group: Group,
  bounds: Bounds,
  degrees: Map<string, number>,
  positions: Map<string, Position>,
): Cluster {
  const color = colorFor(group.key);
  const { x, y, width, height } = bounds;
  const columns = Math.min(
    group.nodes.length,
    Math.max(1, Math.round(Math.sqrt((group.nodes.length * width) / height))),
  );
  const rows = Math.ceil(group.nodes.length / columns);
  const horizontalInset = Math.min(width * 0.12, 52);
  const topInset = Math.min(height * 0.24, 56);
  const bottomInset = Math.min(height * 0.1, 35);
  const cells = Array.from({ length: group.nodes.length }, (_, i) => {
    const row = Math.floor(i / columns);
    const itemsInRow = Math.min(columns, group.nodes.length - row * columns);
    const step = (width - 2 * horizontalInset) / itemsInRow;
    return {
      x: x + horizontalInset + ((i % columns) + 0.5) * step,
      y: y + topInset + ((row + 0.5) * (height - topInset - bottomInset)) / rows,
      maxLabel: Math.max(5, Math.min(23, Math.floor((step - 8) / 8))),
    };
  }).sort(
    (a, b) =>
      Math.hypot(a.x - x - width / 2, a.y - y - height / 2) -
      Math.hypot(b.x - x - width / 2, b.y - y - height / 2),
  );
  const sorted = [...group.nodes].sort(
    (a, b) =>
      (degrees.get(b.id) ?? 0) - (degrees.get(a.id) ?? 0) ||
      (b.count ?? 0) - (a.count ?? 0) ||
      a.id.localeCompare(b.id),
  );
  sorted.forEach((node, i) =>
    positions.set(node.id, {
      ...cells[i],
      color,
      importance: degrees.get(node.id) ?? 0,
      cluster: group.key,
    }),
  );
  return { key: group.key, label: group.label, color, count: group.nodes.length, ...bounds };
}

export function layoutProjectGraph(graph: Graph) {
  const positions = new Map<string, Position>();
  const clusters: Cluster[] = [];
  const degrees = new Map<string, number>();
  for (const edge of graph.edges) {
    for (const id of [edge.from, edge.to])
      degrees.set(id, (degrees.get(id) ?? 0) + Math.log2(2 + edge.count));
  }
  const focus = graph.nodes.find((node) => node.id === graph.focusId);
  if (focus) {
    const incoming = new Set<string>();
    const outgoing = new Set<string>();
    for (const edge of graph.edges) {
      if (edge.from === focus.id) outgoing.add(edge.to);
      if (edge.to === focus.id) incoming.add(edge.from);
    }
    const left = graph.nodes.filter((node) => node.id !== focus.id && incoming.has(node.id));
    const right = graph.nodes.filter(
      (node) => node.id !== focus.id && !incoming.has(node.id) && outgoing.has(node.id),
    );
    for (const [nodes, side, label] of [
      [left, -1, "指向中心节点"],
      [right, 1, "中心节点指向"],
    ] as const) {
      if (!nodes.length) continue;
      const columns = Math.ceil(Math.sqrt(nodes.length / 2));
      const width = columns * NODE_SPACE;
      const height = Math.max(140, Math.ceil(nodes.length / columns) * NODE_SPACE);
      clusters.push(
        place(
          { key: `direction:${side}`, label, nodes },
          { x: side < 0 ? -155 - width : 155, y: -height / 2, width, height },
          degrees,
          positions,
        ),
      );
    }
    positions.set(focus.id, {
      x: 0,
      y: 0,
      color: "#f0c27a",
      importance: degrees.get(focus.id) ?? 0,
      cluster: "focus",
      maxLabel: 23,
    });
    return { positions, clusters };
  }

  const groups = groupNodes(
    graph,
    new Set([
      ...degrees.keys(),
      ...graph.nodes.filter((node) => node.linked).map((node) => node.id),
    ]),
  );
  if (!groups.length) return { positions, clusters };
  const mass = groups.map((group) => group.nodes.length + 1.4);
  const total = mass.reduce((sum, weight) => sum + weight, 0);
  const width = Math.max(240, Math.sqrt(total * 1.25) * NODE_SPACE);
  const height = Math.max(160, (total * NODE_SPACE ** 2) / width);
  function tile(start: number, end: number, weight: number, bounds: Bounds) {
    if (end - start === 1) {
      const inset = Math.min(12, bounds.width * 0.08, bounds.height * 0.08);
      clusters.push(
        place(
          groups[start],
          {
            x: bounds.x + inset,
            y: bounds.y + inset,
            width: bounds.width - inset * 2,
            height: bounds.height - inset * 2,
          },
          degrees,
          positions,
        ),
      );
      return;
    }
    let leftWeight = mass[start];
    let split = start + 1;
    while (
      split < end - 1 &&
      Math.abs(weight / 2 - leftWeight - mass[split]) < Math.abs(weight / 2 - leftWeight)
    )
      leftWeight += mass[split++];
    const ratio = leftWeight / weight;
    if (bounds.width >= bounds.height) {
      const first = bounds.width * ratio;
      tile(start, split, leftWeight, { ...bounds, width: first });
      tile(split, end, weight - leftWeight, {
        ...bounds,
        x: bounds.x + first,
        width: bounds.width - first,
      });
    } else {
      const first = bounds.height * ratio;
      tile(start, split, leftWeight, { ...bounds, height: first });
      tile(split, end, weight - leftWeight, {
        ...bounds,
        y: bounds.y + first,
        height: bounds.height - first,
      });
    }
  }
  tile(0, groups.length, total, { x: -width / 2, y: -height / 2, width, height });
  return { positions, clusters };
}
