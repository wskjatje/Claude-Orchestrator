'use strict'

const { hostResultPresentation } = require('./agent-result-presentation.cjs')

async function executeFanout({ agents, task, agentTasks, needSynthesis, synthesisStem, serializeBranches, runAgent }) {
  const startedAt = Date.now()

  async function runBranch(agentName) {
    const instruction = agentTasks?.[agentName] || task
    try {
      const result = await runAgent({ agentName, instruction })
      const { content: output, agentTurn } = hostResultPresentation(result)
      const writtenPaths = result.writtenPaths || []
      const deferredWrites = result.deferredWrites || []
      const ok = Boolean(result.ok && !result.truncated && (output || writtenPaths.length || deferredWrites.length))
      const error = ok ? null : result.error || (result.truncated ? '分支达到工具轮次上限' : '分支未返回结果')
      return {
        agentName, ok, output, writtenPaths, deferredWrites, error,
        agentTurn: { ...agentTurn, status: ok ? 'succeeded' : 'incomplete' },
        requestId: result.checkpointId || result.execution?.requestId,
        stopReason: result.execution?.stopReason || null,
        verified: result.verified === true,
      }
    } catch (error) {
      return { agentName, ok: false, output: '', error: error?.message || String(error) }
    }
  }

  const outputs = []
  if (serializeBranches) {
    for (const agentName of agents) outputs.push(await runBranch(agentName))
  } else {
    outputs.push(...await Promise.all(agents.map(runBranch)))
  }

  const successfulCount = outputs.filter(output => output.ok).length
  let synthesis = null
  if (needSynthesis && successfulCount) {
    const reports = outputs.map(({ agentName, ok, output, error, writtenPaths, deferredWrites }) => {
      const changes = writtenPaths?.length ? `\n已写入：${writtenPaths.join('、')}` : ''
      const proposals = deferredWrites?.length ? `\n建议改动：${deferredWrites.map(item => item.path).join('、')}` : ''
      return `### ${agentName}\n${ok ? output : `失败：${error}`}${changes}${proposals}`
    }).join('\n\n')
    try {
      const result = await runAgent({ agentName: synthesisStem, instruction: reports, synthesis: true })
      const { content: output, agentTurn } = hostResultPresentation(result)
      const ok = Boolean(result.ok && !result.truncated && output)
      synthesis = { ok, output, error: ok ? null : result.error || '未返回汇总',
        agentTurn: { ...agentTurn, status: ok ? 'succeeded' : 'incomplete' } }
    } catch (error) {
      synthesis = { ok: false, output: '', error: error?.message || String(error) }
    }
  }

  const ok = successfulCount > 0 && successfulCount === outputs.length && (!synthesis || synthesis.ok)
  const status = ok ? 'succeeded' : successfulCount ? 'partial' : 'failed'
  return { ok, status, outputs, synthesis, totalElapsed: Date.now() - startedAt }
}

module.exports = { executeFanout }
