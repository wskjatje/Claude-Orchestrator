/**
 * 回归：进展单位是“当前待办 + 新证据”，不是“本轮有没有写文件”。
 * 这保证「继续」接回任务后，新的搜索结果能推进当前步骤，而不是再次被判空转。
 */
import assert from 'node:assert/strict'
import {
  activeTodoOf,
  createTaskProgressLedger,
  normalizeTaskProgress,
  RESTORED_ROUNDS_PER_TODO,
  TASK_PROGRESS_IDLE_LIMIT,
} from '../server/task-progress.mjs'

assert.equal(TASK_PROGRESS_IDLE_LIMIT, 2)
assert.equal(activeTodoOf([
  { id: 'a', status: 'completed' },
  { id: 'b', status: 'pending' },
]).id, 'b')
assert.equal(activeTodoOf([
  { id: 'a', status: 'pending' },
  { id: 'b', status: 'in_progress' },
]).id, 'b')

const todos = [
  { id: 'a', title: 'A', status: 'completed' },
  { id: 'b', title: 'B', status: 'in_progress' },
  { id: 'c', title: 'C', status: 'pending' },
]
const ledger = createTaskProgressLedger({ todos })

let observed = ledger.observe({ todos, evidenceKeys: ['read:file-1'] })
assert.equal(observed.activeTodoId, 'b')
assert.equal(observed.progressed, true, 'first evidence for the active todo is progress')
assert.equal(observed.idleStreak, 0)

observed = ledger.observe({ todos, evidenceKeys: ['read:file-1'] })
assert.equal(observed.progressed, false, 'same evidence is not progress')
assert.equal(observed.idleStreak, 1)
assert.equal(observed.shouldNudge, true)

observed = ledger.observe({ todos, evidenceKeys: ['read:file-1'] })
assert.equal(observed.idleStreak, 2)
assert.equal(observed.shouldPause, true)

// 关键修复：重复证据之后，新的真实搜索结果仍然推进当前步骤。
observed = ledger.observe({ todos, evidenceKeys: ['read:file-1', 'search:new-hit'] })
assert.equal(observed.progressed, true, 'new search evidence must reset the idle budget')
assert.equal(observed.idleStreak, 0)
assert.equal(observed.shouldPause, false)

// 已读证据被 clearStaleToolResults / compact 清空后重新读回：
// 不新增证据签名，也不能判成空转——否则「读→压缩→再读」会被误杀。
observed = ledger.observe({ todos, evidenceKeys: ['read:file-1'], restoredEvidence: [true] })
assert.equal(observed.progressed, true, 'restored context resets the idle budget')
assert.equal(observed.idleStreak, 0)
assert.equal(observed.shouldPause, false)
assert.equal(observed.restoredEvidence, 1)
assert.equal(observed.freshEvidence.length, 0, 'restoration must not add evidence signatures')
assert.equal(observed.reason, 'restored-context')

// 仍可见的重复读取（被清空过的不算）继续消耗空转预算。
observed = ledger.observe({ todos, evidenceKeys: ['read:file-1'], restoredEvidence: [false] })
assert.equal(observed.progressed, false, 'visible repeats are still idle')
assert.equal(observed.idleStreak, 1)
assert.equal(observed.restoredEvidence, 0)

// 恢复窗口按待办限额：日志实证 gemma4:26b 用 read→clear→read 交替把预算无限重置，
// 38 轮都耗在重读已修好的文件上。额度用完后同样的重读必须重新算空转。
const restoreTodos = [{ id: 'r', title: 'R', status: 'in_progress' }]
const restoreLedger = createTaskProgressLedger({ todos: restoreTodos })
const restoreOutcomes = []
for (let index = 0; index < RESTORED_ROUNDS_PER_TODO + 2; index += 1) {
  restoreOutcomes.push(restoreLedger.observe({ todos: restoreTodos, restoredEvidence: [true, true] }))
}
assert.deepEqual(
  restoreOutcomes.slice(0, RESTORED_ROUNDS_PER_TODO).map((item) => item.progressed),
  Array.from({ length: RESTORED_ROUNDS_PER_TODO }, () => true),
  'the first restorations of a todo are credited',
)
assert.equal(restoreOutcomes[RESTORED_ROUNDS_PER_TODO].progressed, false, 'restoration credit is capped per todo')
assert.equal(restoreOutcomes[RESTORED_ROUNDS_PER_TODO].restoredEvidence, 0)
assert.equal(restoreOutcomes[RESTORED_ROUNDS_PER_TODO].restoredRemaining, 0)
assert.equal(
  restoreOutcomes[RESTORED_ROUNDS_PER_TODO + 1].shouldPause,
  true,
  'an endless read→clear→read loop must eventually pause',
)
// 换到下一项后重新获得恢复额度。
const restoreNext = [
  { id: 'r', title: 'R', status: 'completed' },
  { id: 's', title: 'S', status: 'in_progress' },
]
assert.equal(
  restoreLedger.observe({ todos: restoreNext, restoredEvidence: [true] }).progressed,
  true,
  'a new todo gets its own restoration budget',
)

// 切换步骤：同一条证据对新步骤来说是新的，不能把上一步的空转带过去。
const nextTodos = [
  { id: 'a', title: 'A', status: 'completed' },
  { id: 'b', title: 'B', status: 'completed' },
  { id: 'c', title: 'C', status: 'in_progress' },
]
observed = ledger.observe({ todos: nextTodos, evidenceKeys: ['read:file-1'] })
assert.equal(observed.activeTodoId, 'c')
assert.equal(observed.progressed, true, 'evidence is scoped per todo')
observed = ledger.observe({ todos: nextTodos, evidenceKeys: ['read:file-1'] })
assert.equal(observed.idleStreak, 1)

// 写入与验证同样算证据。
observed = ledger.observe({
  todos: nextTodos,
  writes: [{ key: 'write:2' }],
  verification: { status: 'passed', tool: 'run_tests', exitCode: 0 },
})
assert.equal(observed.progressed, true)
assert.equal(observed.idleStreak, 0)

// 落盘恢复：证据、空转、写入版本和已应用路径都要能接回。
const snapshot = ledger.snapshot({
  writeRevision: 7,
  confirmedAppliedPaths: ['src/a.js'],
  todos: nextTodos,
})
const restored = createTaskProgressLedger({ todos: nextTodos, previous: snapshot })
assert.equal(restored.writeRevision, 7)
assert.deepEqual([...restored.confirmedAppliedPaths], ['src/a.js'])
observed = restored.observe({ todos: nextTodos, evidenceKeys: ['read:file-1'] })
assert.equal(observed.progressed, false, 'restored evidence stays deduplicated')
assert.equal(observed.idleStreak, 1)

// 版本不符的旧记录必须丢弃，不能拿旧证据签名误判新代码。
assert.equal(normalizeTaskProgress({ version: 0, evidence: { a: ['x'] } }), null)

// 证据按待办裁剪，避免长任务把运行记录撑大。
for (let index = 0; index < 40; index += 1) {
  ledger.observe({ todos: nextTodos, evidenceKeys: [`bulk:${index}`] })
}
const capped = ledger.snapshot({ todos: nextTodos })
assert.ok(capped.evidence.c.length <= 16, 'per-todo evidence must stay bounded')
assert.ok(capped.evidence.c.includes('write:2'), 'write evidence must survive the per-todo cap')
assert.ok(
  capped.evidence.c.some((key) => key.startsWith('verify:passed')),
  'verification evidence must survive the per-todo cap',
)
assert.equal(capped.todos.find(({ id }) => id === 'c').status, 'in_progress')

console.log('check-task-progress-ledger: ok (per-todo evidence drives progress and survives resume)')
