import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const HOST_RUN_TERMINAL_STATES = new Set(['succeeded', 'failed', 'cancelled'])

export function hostAgentRunsDir(dataDir) {
  return path.join(path.resolve(String(dataDir || '')), 'host-agent-runs')
}

function runFileName(requestId) {
  return `${crypto.createHash('sha256').update(String(requestId || '')).digest('hex')}.json`
}

export function hostAgentRunPath(dataDir, requestId) {
  return path.join(hostAgentRunsDir(dataDir), runFileName(requestId))
}

export function readHostAgentRun(dataDir, requestId) {
  const id = String(requestId || '').trim()
  if (!id) return null
  try {
    const record = JSON.parse(fs.readFileSync(hostAgentRunPath(dataDir, id), 'utf8'))
    return record?.requestId === id ? record : null
  } catch {
    return null
  }
}

export function writeHostAgentRun(dataDir, record) {
  const id = String(record?.requestId || '').trim()
  if (!id) throw new Error('Host Agent 运行记录缺少 requestId')
  const dir = hostAgentRunsDir(dataDir)
  fs.mkdirSync(dir, { recursive: true })
  const target = hostAgentRunPath(dataDir, id)
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temp, `${JSON.stringify(record)}\n`, 'utf8')
  fs.renameSync(temp, target)
  return record
}

export function listHostAgentRuns(dataDir) {
  const dir = hostAgentRunsDir(dataDir)
  let names = []
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'))
  } catch {
    return []
  }
  const records = []
  for (const name of names) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
      if (record?.requestId) records.push(record)
    } catch {
      // 原子 rename 保证正常记录不会半写；损坏文件不参与恢复。
    }
  }
  return records
}

export function isProcessAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch {
    return false
  }
}

export function hasOwnedActiveHostRun(dataDir, ownerPid) {
  const pid = Number(ownerPid)
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return false
  return listHostAgentRuns(dataDir).some(
    (record) =>
      (record.state === 'queued' || record.state === 'running') &&
      Number(record.ownerPid) === pid &&
      record.cancelRequested !== true,
  )
}

export function recoverableHostAgentRuns(dataDir, currentPid = process.pid) {
  return listHostAgentRuns(dataDir).filter((record) => {
    if (record.cancelRequested === true) return false
    if (record.state !== 'queued' && record.state !== 'running') return false
    const ownerPid = Number(record.ownerPid)
    return ownerPid === Number(currentPid) || !isProcessAlive(ownerPid)
  })
}
