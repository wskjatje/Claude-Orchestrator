import fs from 'node:fs'
import path from 'node:path'
import { graphifyStatus } from './ensure-graphify.mjs'
import editEngine from './edit-engine.cjs'

const DISPLAY_NODE_LIMIT = 900
const DISPLAY_EDGE_LIMIT = 6_000
const INPUT_LIMIT = 64 * 1024 * 1024
const VALID_STATUSES = new Set(['completed', 'in-progress', 'pending', 'optimizable'])
const CONFIDENCE = new Set(['EXTRACTED', 'INFERRED', 'AMBIGUOUS'])
const CONTRACT_FIELDS = new Set(['FUNCTION', 'RETURN_TYPES', 'RETURN_NAMES', 'CATEGORY', 'OUTPUT_NODE'])
let cachedIndex

function graphFile(root, filename) {
  const file = path.join(root, 'graphify-out', filename)
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile() || fs.realpathSync(file) !== file) throw new Error('图谱文件必须位于工作区内')
  if (stat.size > INPUT_LIMIT) throw new Error('图谱文件超过应用内预览大小上限')
  return { file, revision: `${stat.ino}:${stat.size}:${stat.mtimeMs}` }
}

function normalizeIndex(source) {
  if (cachedIndex?.file === source.file && cachedIndex.revision === source.revision) return cachedIndex
  const data = JSON.parse(fs.readFileSync(source.file, 'utf8'))
  if (!Array.isArray(data.nodes)) throw new Error('结构索引缺少可读取的节点列表')
  const nodes = new Map()
  for (const entry of data.nodes) {
    if (!['number', 'string'].includes(typeof entry?.id)) continue
    const id = `node:${entry.id}`
    const file = String(entry.source_file ?? '').replaceAll('\\', '/').slice(0, 1024)
    const label = String(entry.label || entry.norm_label || file || entry.id).slice(0, 300)
    const chineseLabel = [entry.label_zh, entry.display_name_zh, entry.translations?.['zh-CN'], entry.translations?.zh]
      .find(value => typeof value === 'string' && /\p{Script=Han}/u.test(value))?.trim().slice(0, 120)
    const fileName = file.split('/').at(-1)
    const kind = !file ? 'external' : fileName === label || file === label ? 'file'
      : entry._callable_class === true ? 'class' : entry._callable === true ? 'callable' : 'symbol'
    nodes.set(id, { id, label, chineseLabel, file, kind, line: Number(String(entry.source_location || '').match(/^L?(\d+)/)?.[1]) || undefined,
      description: typeof entry.description === 'string' ? entry.description.trim().slice(0, 400) : undefined })
  }
  const rawLinks = Array.isArray(data.links) ? data.links : Array.isArray(data.edges) ? data.edges : []
  const links = []
  const adjacency = new Map()
  for (const edge of rawLinks) {
    const from = `node:${edge?.source ?? edge?.from}`
    const to = `node:${edge?.target ?? edge?.to}`
    if (!nodes.has(from) || !nodes.has(to)) continue
    const relation = String(edge.relation || edge.type || '').slice(0, 80)
    const confidence = CONFIDENCE.has(edge.confidence) ? edge.confidence : undefined
    const link = { from, to, relation, confidence }
    links.push(link)
    for (const id of new Set([from, to])) {
      if (!adjacency.has(id)) adjacency.set(id, [])
      adjacency.get(id).push(link)
    }
  }
  cachedIndex = { ...source, nodes, links, adjacency }
  return cachedIndex
}

function statusOf(node, statuses) {
  const status = statuses?.[node.file]?.status
  return VALID_STATUSES.has(status) ? status : 'pending'
}

function directoryFor(node, depth) {
  if (!node.file) return '未定位来源'
  return node.file.split('/').slice(0, -1).filter(Boolean).slice(0, depth).join('/') || '.'
}

function directoryNode(id) {
  const match = /^directory:(\d{1,3}):(.+)$/.exec(id || '')
  return match ? { depth: Number(match[1]), path: match[2], id, kind: 'directory', label: match[2] === '.' ? '根目录' : match[2] } : null
}

function graphPreview(index, statuses, statusFilter, withStatus, focusId, scopeId) {
  let selected = [...index.nodes.values()].filter(node => !statusFilter || statusOf(node, statuses) === statusFilter)
  const scope = directoryNode(scopeId)
  const focus = index.nodes.get(focusId)
  if (focus) {
    const neighbors = new Set((index.adjacency.get(focusId) || []).map(link => link.from === focusId ? link.to : link.from))
    selected = [focus, ...selected.filter(node => node.id !== focusId && neighbors.has(node.id)).slice(0, DISPLAY_NODE_LIMIT - 1)]
  } else if (scope) selected = selected.filter(node => directoryFor(node, scope.depth) === scope.path)
  const nodeCount = selected.length
  let directoryDepth = scope ? scope.depth + 1 : 3
  let grouped = selected.length > DISPLAY_NODE_LIMIT
  if (grouped && scope) {
    const maxDepth = selected.reduce((max, node) => Math.max(max, node.file.split('/').length - 1), directoryDepth)
    while (directoryDepth < maxDepth && new Set(selected.map(node => directoryFor(node, directoryDepth))).size < 2) directoryDepth++
    const groupCount = new Set(selected.map(node => directoryFor(node, directoryDepth))).size
    grouped = groupCount > 1 && (groupCount <= DISPLAY_NODE_LIMIT || directoryDepth > scope.depth + 1)
  }
  const displayIds = new Map()
  const displayNodes = new Map()
  if (grouped) {
    while (new Set(selected.map(node => directoryFor(node, directoryDepth))).size > DISPLAY_NODE_LIMIT) directoryDepth--
    for (const node of selected) {
      const directory = directoryFor(node, directoryDepth)
      const id = `directory:${directoryDepth}:${directory}`
      displayIds.set(node.id, id)
      const group = displayNodes.get(id) || { id, kind: 'directory', path: directory, label: directory === '.' ? '根目录' : directory, count: 0, ...(withStatus ? { statusCounts: {} } : {}) }
      group.count++
      if (group.statusCounts) {
        const status = statusOf(node, statuses)
        group.statusCounts[status] = (group.statusCounts[status] || 0) + 1
      }
      displayNodes.set(id, group)
    }
  } else {
    for (const node of selected.slice(0, DISPLAY_NODE_LIMIT)) {
      displayIds.set(node.id, node.id)
      displayNodes.set(node.id, { ...node, ...(withStatus ? { status: statusOf(node, statuses) } : {}) })
    }
  }
  const edges = new Map()
  const linked = new Set()
  for (const link of index.links) {
    if (focus && link.from !== focus.id && link.to !== focus.id) continue
    const from = displayIds.get(link.from)
    const to = displayIds.get(link.to)
    if (from == null || to == null || (grouped && from === to)) continue
    const id = JSON.stringify([from, to])
    linked.add(from)
    linked.add(to)
    const entry = edges.get(id) || { id, from, to, count: 0 }
    entry.count++
    edges.set(id, entry)
  }
  return {
    nodes: [...displayNodes.values()].map(node => ({ ...node, linked: linked.has(node.id), ...(node.statusCounts
      ? { status: Object.entries(node.statusCounts).sort((a, b) => b[1] - a[1])[0]?.[0] }
      : {}) })),
    edges: [...edges.values()].sort((a, b) => b.count - a.count).slice(0, DISPLAY_EDGE_LIMIT),
    totalNodes: index.nodes.size,
    totalEdges: index.links.length,
    nodeCount,
    scope: focus ? null : scope,
    focusId: focus?.id,
    edgeLimitReached: edges.size > DISPLAY_EDGE_LIMIT,
    grouped,
  }
}

function sourceEvidence(node, root) {
  if (!node?.line || !node.file || node.kind === 'file' || node.file.split('/').some(segment => segment.startsWith('.'))) return {}
  if (!/\.(py|pyi|[cm]?[jt]sx?|rs|go|java|kt|swift|cs|rb|php|cpp|c|h)$/i.test(node.file)) return {}
  try {
    const absolute = editEngine.resolveSafeWorkspacePath(root, node.file, { normalizeModelPaths: false })
    if (!absolute) return {}
    const stat = fs.statSync(absolute)
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return {}
    const lines = fs.readFileSync(absolute, 'utf8').split(/\r?\n/)
    const i = node.line - 1
    const symbol = node.label.split('(')[0].split('.').at(-1)
    const signature = lines[i]?.trim().slice(0, 360)
    if (!signature || !symbol || !signature.split(/[^\p{L}\p{N}_$]+/u).includes(symbol)) return {}
    const python = /\.pyi?$/i.test(node.file)
    const after = lines.slice(i + 1, i + 15).join('\n')
    const before = lines.slice(Math.max(0, i - 12), i).join('\n')
    const comment = python ? after.match(/^\s*("""|''')([\s\S]*?)\1/)?.[2]
      : before.match(/\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\s*$/)?.[1]
    const documentation = comment?.split('\n').map(line => line.trim().replace(/^\*\s*/, '')).join('\n').trim().slice(0, 400)
    const contract = new Map()
    if (python && node.kind === 'class') {
      const classIndent = lines[i].search(/\S/)
      let memberIndent = Infinity
      for (const line of lines.slice(i + 1, i + 180)) {
        const indent = line.search(/\S/)
        if (indent < 0 || line.trimStart().startsWith('#')) continue
        if (indent <= classIndent) break
        memberIndent = Math.min(memberIndent, indent)
        if (indent !== memberIndent) continue
        const field = line.trim().match(/^([A-Z_]+)\s*=\s*([\w\s'",().\-/]+?)(?:\s+#.*)?$/)
        if (field && CONTRACT_FIELDS.has(field[1])) contract.set(field[1], { name: field[1], value: field[2].slice(0, 160) })
      }
    }
    return { signature, documentation, contract: [...contract.values()] }
  } catch { return {} }
}

function graphDetail(index, root, id, statuses, statusFilter) {
  const rawNode = index.nodes.get(id)
  const groupedId = directoryNode(id)
  if (!rawNode && !groupedId) return null
  const depth = groupedId?.depth
  const directory = groupedId?.path
  const members = rawNode ? [rawNode] : [...index.nodes.values()].filter(node =>
    directoryFor(node, depth) === directory && (!statusFilter || statusOf(node, statuses) === statusFilter))
  if (!members.length) return null
  const memberIds = new Set(members.map(node => node.id))
  const relations = new Map()
  const counts = new Map()
  let internal = 0
  const touched = rawNode ? index.adjacency.get(id) || [] : index.links
  for (const link of touched) {
    const from = memberIds.has(link.from)
    const to = memberIds.has(link.to)
    if (!from && !to) continue
    const direction = from && to ? 'internal' : from ? 'outgoing' : 'incoming'
    const key = JSON.stringify([direction, link.relation])
    const count = counts.get(key) || { direction, relation: link.relation, count: 0 }
    count.count++
    counts.set(key, count)
    if (direction === 'internal') { internal++; continue }
    const neighbor = index.nodes.get(from ? link.to : link.from)
    if (!neighbor) continue
    const neighborDirectory = rawNode ? null : directoryFor(neighbor, depth)
    const target = rawNode ? neighbor : directoryNode(`directory:${depth}:${neighborDirectory}`)
    const rowKey = JSON.stringify([key, target.id, link.confidence])
    const row = relations.get(rowKey) || { direction, relation: link.relation, confidence: link.confidence, target, count: 0 }
    row.count++
    relations.set(rowKey, row)
  }
  const kinds = Object.create(null)
  for (const member of members) kinds[member.kind] = (kinds[member.kind] || 0) + 1
  return {
    node: rawNode || { ...groupedId, count: members.length },
    kinds,
    counts: [...counts.values()].sort((a, b) => b.count - a.count),
    relations: [...relations.values()].sort((a, b) => b.count - a.count).slice(0, 36),
    relationTotal: relations.size,
    internal,
    examples: rawNode ? [] : members.filter(node => ['callable', 'class', 'file'].includes(node.kind)).slice(0, 8),
    ...(rawNode ? sourceEvidence(rawNode, root) : {}),
  }
}

export function graphLabelCandidates(workspace, ids) {
  const root = fs.realpathSync(workspace)
  const graph = graphFile(root, 'graph.json')
  if (!graph) return { root, nodes: [] }
  const index = normalizeIndex(graph)
  const wanted = [...new Set(ids)].filter(id => typeof id === 'string' && id.length <= 1024).slice(0, 30)
  const directories = new Map()
  const validDirectories = new Set()
  for (const id of wanted) {
    const directory = directoryNode(id)
    if (directory) directories.set(id, { ...directory, examples: [] })
  }
  for (const node of index.nodes.values()) {
    for (const directory of directories.values()) {
      if (directoryFor(node, directory.depth) !== directory.path) continue
      validDirectories.add(directory.id)
      if (directory.examples.length < 4 && ['file', 'class', 'callable'].includes(node.kind)) {
        directory.examples.push(node.label)
      }
    }
  }
  return { root, nodes: wanted.map(id => index.nodes.get(id) || (validDirectories.has(id) ? directories.get(id) : null)).filter(Boolean) }
}

export function readWorkspaceGraphPreview(workspace, options = {}) {
  if (!workspace) return { ok: false, error: '未选择工作区' }
  const state = graphifyStatus(workspace)
  if (!state.ok) return state
  const { workspace: root, updating, rebuilding, updateError, graphMtimeMs } = state
  const result = { ok: true, workspace: root, updating, updateError, updatedAt: graphMtimeMs }
  try {
    const source = graphFile(root, 'graph.json')
    if (!source) return { ...result, missing: true }
    const withStatus = options.variant === 'status'
    const statusFilter = withStatus && VALID_STATUSES.has(options.status) ? options.status : null
    const statusSource = withStatus ? graphFile(root, 'node-status.json') : null
    const focusId = typeof options.focusId === 'string' ? options.focusId.slice(0, 1024) : null
    const scopeId = typeof options.scopeId === 'string' ? options.scopeId.slice(0, 1024) : null
    const version = JSON.stringify([root, source.revision, withStatus, statusSource?.revision, statusFilter, focusId, scopeId])
    if (rebuilding || version === options.version) return { ...result, unchanged: true, indexRevision: source.revision }
    const index = normalizeIndex(source)
    const statuses = statusSource ? JSON.parse(fs.readFileSync(statusSource.file, 'utf8')).nodes : null
    if (typeof options.nodeId === 'string') {
      const detail = graphDetail(index, root, options.nodeId.slice(0, 1024), statuses, statusFilter)
      return { ...result, detail }
    }
    if (typeof options.query === 'string') {
      const query = options.query.trim().slice(0, 180).toLowerCase()
      const matches = query ? [...index.nodes.values()].filter(node =>
        (!statusFilter || statusOf(node, statuses) === statusFilter) && `${node.label} ${node.chineseLabel || ''} ${node.file}`.toLowerCase().includes(query)) : []
      const rank = node => node.label.toLowerCase() === query ? 0 : node.label.toLowerCase().startsWith(query) ? 1 : 2
      return { ...result, matches: matches.sort((a, b) => rank(a) - rank(b)).slice(0, 24) }
    }
    return { ...result, version, indexRevision: source.revision, graph: graphPreview(index, statuses, statusFilter, withStatus, focusId, scopeId) }
  } catch (error) {
    return { ...result, ok: false, error: `读取工作区图谱失败：${error.message}` }
  }
}
