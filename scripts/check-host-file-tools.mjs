import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { applyUnifiedPatch } = require('../server/edit-patch.cjs')

const patched = applyUnifiedPatch(
  'one\ntwo\nthree\n',
  '@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three',
)
assert.equal(patched.ok, true)
assert.equal(patched.content, 'one\nTWO\nthree\n')
assert.equal(applyUnifiedPatch('one\n', '@@ -1 +1 @@\n-wrong\n+two').ok, false)

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claudecode-host-file-tools-'))
process.env.WORKBENCH_WORKSPACE = root
process.env.CLAUDE_ORCHESTRATOR_USER_DATA = path.join(root, '.test-user-data')
fs.mkdirSync(path.join(root, 'src'), { recursive: true })
fs.writeFileSync(path.join(root, 'src/a.txt'), 'alpha\nbeta\ngamma\n')
fs.writeFileSync(path.join(root, 'src/b.txt'), 'first\nsecond\n')
// 大型无关资产不得阻断目标文件的过程写入。用稀疏文件避免测试真实占用 256 MB。
fs.writeFileSync(path.join(root, 'unrelated-model.bin'), '')
fs.truncateSync(path.join(root, 'unrelated-model.bin'), 256 * 1024 * 1024)

const { runTool, plannedTurnLimit } = await import('../server/host-agent-loop.mjs')
const { buildCodeIndex } = await import('../server/code-index.mjs')
const { workspaceRipgrep } = await import('../server/workspace-ripgrep.mjs')
const { saveWorkspace } = await import('../server/store.mjs')
saveWorkspace(root)
assert.equal(plannedTurnLimit(16, 4), 16)
assert.equal(plannedTurnLimit(16, 5), 34)
assert.equal(plannedTurnLimit(16, 20), 40)
const ctx = {
  root,
  mode: 'agent',
  deferredWrites: [],
  writtenPaths: new Set(),
  readPaths: new Set(),
  readSnapshots: new Map(),
  readCoverage: new Map(),
  rollbackSnapshots: new Map(),
  readMaxChars: 16_000,
  filePatches: [],
  ranVerify: false,
  verificationPassed: false,
  lastVerificationOutput: '',
  lastVerificationTool: '',
  writeRevision: 0,
  requestId: 'file-tools-test',
  requestSignal: new AbortController().signal,
  mcpRuntime: null,
  checkpointDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'claudecode-file-tool-checkpoints-')),
  turnCheckpoint: null,
  commandChangedPaths: new Set(),
}

try {
  const listed = await runTool('list_dir', { path: 'src' }, ctx)
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.entries.map((entry) => entry.name), ['a.txt', 'b.txt'])

  const globbed = await runTool('glob', { pattern: 'src/**/*.txt' }, ctx)
  assert.equal(globbed.ok, true)
  assert.deepEqual(globbed.matches, ['src/a.txt', 'src/b.txt'])

  fs.mkdirSync(path.join(root, 'other'))
  fs.writeFileSync(path.join(root, 'other/a.txt'), 'Different file\n')
  fs.writeFileSync(path.join(root, 'src/retired.txt'), 'staleFixtureIdentifier\n')
  assert.equal((await buildCodeIndex({ embed: false })).ok, true)
  fs.unlinkSync(path.join(root, 'src/retired.txt'))
  const missing = await runTool('read_file', { path: 'missing/a.txt' }, ctx)
  assert.equal(missing.errorCode, 'file-not-found')
  assert.deepEqual(missing.suggestedPaths.sort(), ['other/a.txt', 'src/a.txt'])
  assert.equal(ctx.readPaths.size, 0, '同名候选不能被算作已读取')
  assert.equal((await runTool('read_file', { path: 'src' }, ctx)).errorCode, 'not-a-file')
  const search = await runTool('code_search', { query: 'staleFixtureIdentifier' }, ctx)
  assert.equal(search.ok, true, '搜索无匹配也能成功结束')
  assert.deepEqual(search.semantic, [], '从结果中排除索引里已删除的文件')
  assert.deepEqual(search.ripgrep, [])
  const fileSearch = await runTool('code_search', { query: 'a.txt' }, ctx)
  assert.deepEqual(fileSearch.files.sort(), ['other/a.txt', 'src/a.txt'])
  assert.equal((await workspaceRipgrep({ query: 'alpha', expectedWorkspace: path.dirname(root) })).ok, false)

  const todos = await runTool('todo_write', {
    items: [
      { id: 'read', title: '读取文件', status: 'completed' },
      { id: 'edit', title: '修改文件', status: 'in_progress' },
    ],
  }, ctx)
  assert.equal(todos.ok, true)
  assert.equal(todos.completed, 1)
  const partial = await runTool('todo_write', {
    items: [{ id: 'edit', status: 'completed' }],
  }, ctx)
  assert.equal(partial.ok, true)
  assert.deepEqual(partial.items.map(({ id, title, status }) => [id, title, status]),
    [['read', '读取文件', 'completed'], ['edit', '修改文件', 'completed']])
  const resetPlan = await runTool('todo_write', {
    items: [{ id: 'read', title: '读取文件', status: 'in_progress' }],
  }, ctx)
  assert.equal(resetPlan.ok, false)
  assert.equal(ctx.todos[0].status, 'completed')
  assert.equal(ctx.todos[1].id, 'edit')
  assert.equal((await runTool('todo_write', { items: [{ id: 'unknown', status: 'pending' }] }, ctx)).ok, false)
  assert.equal(ctx.todos.length, 2)

  const invalidTodos = await runTool('todo_write', {
    items: [
      { id: 'a', title: 'A', status: 'in_progress' },
      { id: 'b', title: 'B', status: 'in_progress' },
    ],
  }, ctx)
  assert.equal(invalidTodos.ok, false)

  const patchResult = await runTool('apply_patch', {
    path: 'src/a.txt',
    patch: '@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma',
  }, ctx)
  assert.equal(patchResult.ok, true)
  assert.equal(ctx.rollbackSnapshots.has('src/a.txt'), true)
  assert.match(fs.readFileSync(path.join(root, 'src/a.txt'), 'utf8'), /BETA/)

  const created = await runTool('write_file', { path: 'src/new.txt', content: 'created\n' }, ctx)
  assert.equal(created.ok, true)
  const workingCheckpointDir = ctx.checkpointDataDir
  ctx.checkpointDataDir = path.join(root, 'src/new.txt') // Existing file where a directory is required.
  const checkpointFailure = await runTool('write_file', { path: 'src/blocked.txt', content: 'attempt\n' }, ctx)
  ctx.checkpointDataDir = workingCheckpointDir
  assert.equal(checkpointFailure.ok, false)
  assert.deepEqual(checkpointFailure.rolledBackPaths, ['src/blocked.txt'])
  assert.equal(fs.existsSync(path.join(root, 'src', 'blocked.txt')), false)
  assert.equal(fs.readFileSync(path.join(root, 'src', 'new.txt'), 'utf8'), 'created\n')
  assert.match(fs.readFileSync(path.join(root, 'src', 'a.txt'), 'utf8'), /BETA/)

  const blindOverwrite = await runTool('write_file', { path: 'src/new.txt', content: 'blind\n' }, ctx)
  assert.equal(blindOverwrite.ok, false)
  assert.match(blindOverwrite.error, /完整读取/)
  const readCreated = await runTool('read_file', { path: 'src/new.txt', limit: 200 }, ctx)
  assert.equal(readCreated.ok, true)
  const safeOverwrite = await runTool('write_file', { path: 'src/new.txt', content: 'safe\n' }, ctx)
  assert.equal(safeOverwrite.ok, true, JSON.stringify(safeOverwrite))

  const multi = await runTool('multi_edit', {
    edits: [
      { path: 'src/a.txt', old_string: 'gamma', new_string: 'GAMMA' },
      { path: 'src/b.txt', old_string: 'second', new_string: 'SECOND' },
    ],
  }, ctx)
  assert.equal(multi.ok, true)
  assert.deepEqual(multi.written, ['src/a.txt', 'src/b.txt'])

  const moved = await runTool('move_file', { from: 'src/b.txt', to: 'src/c.txt' }, ctx)
  assert.equal(moved.ok, true)
  assert.equal(fs.existsSync(path.join(root, 'src/b.txt')), false)
  assert.equal(fs.existsSync(path.join(root, 'src/c.txt')), true)

  const deleted = await runTool('delete_file', { path: 'src/c.txt' }, ctx)
  assert.equal(deleted.ok, true)
  assert.equal(fs.existsSync(path.join(root, 'src/c.txt')), false)
  assert.equal(ctx.filePatches.some((patch) => patch.operation === 'delete'), true)
  assert.equal(ctx.filePatches.some((patch) => patch.operation === 'move'), true)

  const planCtx = { ...ctx, mode: 'plan' }
  const planMove = await runTool('move_file', { from: 'src/a.txt', to: 'src/z.txt' }, planCtx)
  assert.equal(planMove.ok, false)
  assert.match(planMove.error, /Plan 只能审阅文本改动/)

  console.log('check-host-file-tools: ok')
} finally {
  fs.rmSync(ctx.checkpointDataDir, { recursive: true, force: true })
  fs.rmSync(root, { recursive: true, force: true })
}
