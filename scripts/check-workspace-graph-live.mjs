import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-graph-live-'))
const workspace = fs.realpathSync(temp)
process.env.CLAUDE_ORCHESTRATOR_USER_DATA = path.join(workspace, 'user-data')
const { resolveGraphifyCmd, setGraphifyChangedEmitter, updateWorkspaceGraphAst, watchWorkspaceGraph } = await import('../server/ensure-graphify.mjs')
const { readWorkspaceGraphPreview } = await import('../server/workspace-graph-preview.mjs')
const { layoutProjectGraph } = await import('../web/src/lib/project-graph-layout.ts')
const cmd = resolveGraphifyCmd(workspace)
assert.ok(cmd, '本地实时图谱验证需要安装 graphify')

// 第一次变化完成 AST 后暂时阻止子进程退出，确保下一次保存发生在上一批执行期间。
const wrapper = path.join(workspace, '.graphify-fixture')
const barrier = path.join(workspace, 'graphify-out', '.test-barrier')
const cli = cmd.kind === 'bin' ? [cmd.bin] : [cmd.python, '-m', 'graphify']
fs.writeFileSync(wrapper, `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const [command, ...prefix] = ${JSON.stringify(cli)};
const barrier = ${JSON.stringify(barrier)};
const result = spawnSync(command, [...prefix, ...process.argv.slice(2)], { stdio: 'inherit' });
process.exitCode = result.status ?? 1;
if (fs.existsSync(barrier)) {
  fs.writeFileSync(barrier + '-ready', '');
  const timer = setInterval(() => { if (!fs.existsSync(barrier)) clearInterval(timer); }, 20);
  setTimeout(() => clearInterval(timer), 6000).unref();
}
`, { mode: 0o755 })
process.env.WORKBENCH_GRAPHIFY = wrapper
const events = []
setGraphifyChangedEmitter(event => events.push(event))

async function waitUntil(get, timeout = 8000) {
  const stop = Date.now() + timeout
  while (Date.now() < stop) {
    const result = get()
    if (result) return result
    await wait(50)
  }
  assert.fail('等待图谱事件超时')
}

try {
  const first = path.join(workspace, 'sample.py')
  fs.writeFileSync(first, 'def original_symbol():\n    """返回初始化数据。"""\n    return helper_symbol()\n\ndef helper_symbol():\n    return 1\n')
  const built = await updateWorkspaceGraphAst(workspace)
  assert.equal(built.ok, true, built.error)
  const initial = readWorkspaceGraphPreview(workspace)
  assert.ok(initial.graph?.nodes.some(node => node.label.includes('original_symbol')))
  const found = readWorkspaceGraphPreview(workspace, { query: 'original_symbol' }).matches[0]
  assert.equal(found.kind, 'callable')
  const evidence = readWorkspaceGraphPreview(workspace, { nodeId: found.id }).detail
  assert.equal(evidence.documentation, '返回初始化数据。')
  assert.ok(evidence.relations.some(item => item.relation === 'calls' && item.direction === 'outgoing' && item.target.label.includes('helper_symbol')))
  assert.equal(readWorkspaceGraphPreview(workspace, { focusId: found.id }).graph.grouped, false)
  assert.equal(readWorkspaceGraphPreview(workspace, { version: initial.version }).unchanged, true)

  await watchWorkspaceGraph(workspace, { reconcile: false })
  fs.writeFileSync(barrier, '')
  fs.writeFileSync(first, 'def intermediate_symbol():\n    return 2\n')
  await waitUntil(() => fs.existsSync(`${barrier}-ready`))
  assert.equal(readWorkspaceGraphPreview(workspace).updating, true)
  fs.renameSync(first, path.join(workspace, 'renamed.py'))
  fs.writeFileSync(path.join(workspace, 'renamed.py'), 'def final_symbol():\n    return 3\n')
  await wait(2300)
  fs.rmSync(barrier)
  const refreshed = await waitUntil(() => {
    const result = readWorkspaceGraphPreview(workspace, { version: initial.version })
    return result.graph?.nodes.some(node => node.label.includes('final_symbol')) && result
  })
  assert.ok(!refreshed.graph.nodes.some(node => node.label.includes('original_symbol') || node.label.includes('intermediate_symbol')))
  assert.equal(fs.existsSync(path.join(workspace, 'graphify-out', '.needs_update')), false)
  assert.ok(events.some(event => event.updating))
  assert.ok(events.some(event => !event.updating && !event.error))

  watchWorkspaceGraph(null)
  const graphPath = path.join(workspace, 'graphify-out', 'graph.json')
  const nodes = Array.from({ length: 1000 }, (_, i) => ({ id: i, source_file: `src/folder-${i % 10}/module-${i}.py` }))
  fs.writeFileSync(graphPath, JSON.stringify({ nodes, edges: [{ from: 0, to: 1 }] }))
  const large = readWorkspaceGraphPreview(workspace)
  assert.equal(large.graph.grouped, true)
  assert.equal(large.graph.totalNodes, 1000)
  assert.equal(large.graph.nodes.length, 10)
  assert.equal(large.graph.edges.length, 1)
  const group = large.graph.nodes.find(node => node.path === 'src/folder-1')
  const scope = readWorkspaceGraphPreview(workspace, { scopeId: group.id }).graph
  assert.equal(scope.scope.id, group.id)
  assert.equal(scope.nodes.length, 100)
  assert.ok(scope.nodes.every(node => node.file.startsWith('src/folder-1/')))
  const arranged = layoutProjectGraph(large.graph)
  assert.equal(arranged.positions.size, large.graph.nodes.length)
  assert.equal(new Set([...arranged.positions.values()].map(({x,y}) => `${x}:${y}`)).size, large.graph.nodes.length)
  assert.ok(arranged.clusters.some(cluster => cluster.key === 'isolated' && cluster.count === 8))
  for (const point of arranged.positions.values()) {
    const zone = arranged.clusters.find(cluster => cluster.key === point.cluster)
    assert.ok(point.x >= zone.x && point.x <= zone.x + zone.width && point.y >= zone.y && point.y <= zone.y + zone.height)
  }
  const outsideProjection = readWorkspaceGraphPreview(workspace, { query: 'module-998.py' }).matches[0]
  assert.equal(outsideProjection.id, 'node:998')
  assert.equal(readWorkspaceGraphPreview(workspace, { focusId: outsideProjection.id }).graph.nodes[0].id, outsideProjection.id)
  const { saveChatSettings } = await import('../server/store.mjs')
  const { resolveWorkspaceGraphLabels } = await import('../server/workspace-graph-labels.mjs')
  saveChatSettings({ localOllamaModel: 'explicit-model:2b', chatEnabledLocalModels: ['explicit-model:2b'] })
  const originalFetch = globalThis.fetch
  let generationCount = 0
  globalThis.fetch = async (url, options) => {
    assert.equal(url.hostname, '127.0.0.1')
    if (url.pathname === '/api/tags') return Response.json({ models: [{ name: 'explicit-model:2b' }] })
    const payload = JSON.parse(options.body)
    assert.equal(payload.model, 'explicit-model:2b')
    generationCount++
    const terms = JSON.parse(payload.messages[1].content)
    return Response.json({ message: { content: JSON.stringify({ items: terms.map((row, i) => ({ index: row.index, zh: i === 0 ? '工作区模块' : i === 1 ? null : 'AmbiguousIdentifier' })) }) } })
  }
  try {
    const ids = ['node:998', 'node:999', 'node:997']
    const localized = await resolveWorkspaceGraphLabels(workspace, { ids, generate: true })
    assert.equal(localized.names['node:998'], '工作区模块')
    assert.equal(localized.names['node:999'], undefined)
    assert.equal(localized.names['node:997'], undefined)
    const cached = await resolveWorkspaceGraphLabels(workspace, { ids, generate: true })
    assert.equal(generationCount, 1)
    assert.equal(cached.names['node:998'], '工作区模块')
    assert.equal(cached.reviewed.length, 3)
    assert.equal((await resolveWorkspaceGraphLabels(workspace, { ids, workspace: '/another/workspace', generate: true })).ok, false)
  } finally { globalThis.fetch = originalFetch }
  console.log('check-workspace-graph-live: ok (实时更新、目录下钻、分区布局、中文名称与原名保留)')
} finally {
  watchWorkspaceGraph(null)
  fs.rmSync(barrier, { force: true })
  fs.rmSync(workspace, { recursive: true, force: true })
}
