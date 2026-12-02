import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-file-lifecycle-'))
const first = fs.realpathSync(fs.mkdtempSync(path.join(temp, 'first-')))
const second = fs.realpathSync(fs.mkdtempSync(path.join(temp, 'second-')))
process.env.CLAUDE_ORCHESTRATOR_USER_DATA = path.join(temp, 'state')
process.env.WORKBENCH_WORKSPACE = first

const { dispatchRpc: rpc, stopTaskScheduler } = await import('../server/handlers.mjs')
try {
  const choose = (root) => rpc('workspace:choose', [root])
  const read = (file, root) => rpc('workspace:readTextFile', [file, root])
  const write = (items, root) => rpc('workspace:applyWriteFence', [items, root])
  const mutate = (workspaceRoot, operation, relPath, name) =>
    rpc('workspace:mutateExplorerPath', [{ workspaceRoot, operation, relPath, name }])
  const name = 'version..bak'
  const a = path.join(first, name)
  const b = path.join(second, name)
  fs.writeFileSync(a, '')
  fs.writeFileSync(b, 'second project')
  const initial = await read(name, first)
  assert.equal(initial.ok, true)
  assert.equal(initial.text, '')
  assert.ok(initial.version)
  assert.equal((await choose(a)).ok, false)
  assert.equal(await rpc('workspace:get'), first)
  assert.equal(await choose(second), second)
  assert.equal((await read(name, first)).ok, false)
  assert.equal((await write([{ path: name, content: 'draft', expectedFingerprint: initial.version }], first)).ok, false)
  assert.equal(fs.readFileSync(b, 'utf8'), 'second project')
  assert.equal(await choose(first), first)

  fs.writeFileSync(a, 'outside edit')
  assert.equal((await write([{ path: name, content: 'draft', expectedFingerprint: initial.version }], first)).conflict, true)
  assert.equal((await write([{ path: name }], first)).ok, false)
  assert.equal((await write([{ path: name, content: 'must be new', expectMissing: true }], first)).conflict, true)
  assert.equal(fs.readFileSync(a, 'utf8'), 'outside edit')
  assert.equal((await write([{ path: name, content: '' }], first)).ok, true)
  const directory = path.join(first, 'directory')
  fs.mkdirSync(directory)
  const failed = await write([
    { path: name, content: 'must roll back' },
    { path: 'nested/new.txt', content: 'must disappear' },
    { path: 'directory', content: 'cannot overwrite a directory' },
  ], first)
  assert.equal(failed.ok, false)
  assert.deepEqual(failed.written, [])
  assert.equal(fs.readFileSync(a, 'utf8'), '')
  assert.equal(fs.existsSync(path.join(first, 'nested')), false)

  assert.equal((await mutate(first, 'create-directory', '', 'docs')).ok, true)
  assert.equal((await mutate(first, 'create-file', 'docs', 'note.txt')).ok, true)
  assert.equal((await mutate(first, 'create-file', 'docs', 'note.txt')).ok, false)
  assert.equal((await mutate(first, 'rename', 'docs/note.txt', 'note-renamed.txt')).ok, true)
  assert.equal((await mutate(first, 'rename', 'docs', 'moved')).ok, true)
  assert.equal((await mutate(second, 'delete', 'moved/note-renamed.txt')).ok, false)
  fs.chmodSync(path.join(first, 'moved/note-renamed.txt'), 0o640)
  const snapshot = await read('moved/note-renamed.txt', first)
  const staleDelete = await rpc('workspace:mutateExplorerPath', [{
    workspaceRoot: first,
    operation: 'delete',
    relPath: 'moved/note-renamed.txt',
    expectedFingerprint: 'outdated-version',
  }])
  assert.equal(staleDelete.ok, false)
  assert.equal(fs.existsSync(path.join(first, 'moved/note-renamed.txt')), true)
  const deletion = await mutate(first, 'delete', 'moved/note-renamed.txt')
  assert.equal(deletion.ok, true, deletion.error)
  assert.ok(deletion.checkpointId)
  assert.equal((await read('moved/note-renamed.txt', first)).missing, true)
  const resurrection = await write([
    { path: 'moved/note-renamed.txt', content: 'stale draft', expectedFingerprint: snapshot.version },
  ], first)
  assert.equal(resurrection.missing, true, resurrection.error)
  assert.equal(fs.existsSync(path.join(first, 'moved/note-renamed.txt')), false)
  const undo = await rpc('workspace:restoreAgentCheckpoint', [{ id: deletion.checkpointId }])
  assert.equal(undo.ok, true, undo.error)
  assert.equal(fs.readFileSync(path.join(first, 'moved/note-renamed.txt'), 'utf8'), '')
  assert.equal(fs.statSync(path.join(first, 'moved/note-renamed.txt')).mode & 0o777, 0o640)

  const projectSkills = path.join(first, '.claude/skills')
  fs.mkdirSync(projectSkills, { recursive: true })
  fs.writeFileSync(path.join(projectSkills, 'lifecycle-project-fixture.md'), '# project skill\n')
  assert.equal((await rpc('claudeSkills:readMarkdown', ['lifecycle-project-fixture.md'])).content, '# project skill\n')

  await rpc('workspace:clear')
  assert.equal(await rpc('workspace:get'), null)
  assert.equal(await rpc('workspace:get'), null)
  assert.equal((await write([{ path: name, content: 'blocked' }], first)).ok, false)
  console.log('check-workspace-file-lifecycle: ok (工作区隔离、版本冲突、整批回滚、删除恢复、项目 Skill)')
} finally {
  stopTaskScheduler()
  const { watchWorkspaceGraph } = await import('../server/ensure-graphify.mjs')
  watchWorkspaceGraph(null)
  fs.rmSync(temp, { recursive: true, force: true })
}
