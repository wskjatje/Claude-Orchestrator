/** 回归：模型、工具、项目、工作区、任务、用户六层失败必须可区分。 */
import assert from 'node:assert/strict'
import {
  FAILURE_LAYERS,
  classifyFailure,
  failureSummary,
} from '../server/failure-taxonomy.mjs'

const expected = [
  ['model-timeout', 'model', true],
  ['model-tools-unsupported', 'model', false],
  ['tool-protocol', 'tool', true],
  ['mcp-outcome-unknown', 'tool', false],
  ['verification-failed', 'project', true],
  ['verification-unavailable', 'project', true],
  ['workspace-conflict', 'workspace', true],
  ['workspace-changed', 'workspace', true],
  ['no-progress', 'task', true],
  ['tool-turn-limit', 'task', true],
  ['task-incomplete', 'task', true],
  ['budget-limit', 'task', false],
  ['aborted', 'user', false],
]
for (const [code, layer, retryable] of expected) {
  const failure = classifyFailure({ errorType: code, message: code })
  assert.equal(failure.layer, layer, `${code} must belong to ${layer}`)
  assert.equal(failure.retryable, retryable, `${code} retryable mismatch`)
  assert.ok(FAILURE_LAYERS[layer]?.label, `${layer} must have a label`)
  assert.ok(failure.nextAction, `${code} must suggest a next action`)
}

// 没有显式 errorType 时，从真实错误文本归层；不从正文猜测执行结果。
assert.equal(classifyFailure({ message: 'Stream idle timeout' }).layer, 'model')
assert.equal(classifyFailure({ message: 'waiting for model response headers 超时' }).layer, 'model')
assert.equal(classifyFailure({ message: 'model tools not supported' }).layer, 'model')
assert.equal(classifyFailure({ message: 'pytest assertion failed: 3 failed' }).layer, 'project')
assert.equal(classifyFailure({ message: '工作区发生切换' }).layer, 'workspace')
assert.equal(classifyFailure({ message: 'MCP 调用结果未确认' }).layer, 'tool')
assert.equal(classifyFailure({ message: '工具参数无效：path required' }).layer, 'tool')
assert.equal(classifyFailure({ aborted: true }).layer, 'user')

const summary = failureSummary(classifyFailure({
  errorType: 'no-progress',
  message: 'x'.repeat(900),
}))
assert.equal(summary.layer, 'task')
assert.equal(summary.code, 'no-progress')
assert.equal(summary.message.length, 400)
assert.equal(summary.retryable, true)

console.log('check-failure-taxonomy: ok (model/tool/project/workspace/task/user separated)')
