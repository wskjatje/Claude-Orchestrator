/**
 * 任务进展账本（Task Progress Ledger）。
 *
 * 进展的单位不是“回合”，而是“当前待办 + 新证据”：
 * - 只读、检索、写入、验证都产生证据；
 * - 同一证据第一次出现在当前待办上 = 真实进展；
 * - 同一待办重复同一证据 = 才消耗空转预算；
 * - 证据被上下文压缩清空后再读回 = 恢复窗口，重置预算但不重复记账（每个待办限额 3 轮）；
 * - 切换待办、产生新写入、验证状态变化 = 真实进展。
 *
 * 账本与 todos 一起随 saveProgress 落盘，所有执行入口（单 Agent、多 Agent、
 * 任务链、MCP）都从同一份 taskProgress 恢复，避免“续跑只接回 todos”。
 */

export const TASK_PROGRESS_VERSION = 1
export const TASK_PROGRESS_IDLE_LIMIT = 2
const MAX_EVIDENCE_PER_TODO = 16
// 「上下文被清空后再读回来」按待办给固定的恢复额度，而不是无限续期：
// 日志实证 gemma4:26b 在 16k 窗口里用 read→clear→read 交替把空转预算一直重置，
// 38 轮都在重读同一个已修好的文件。每个待办最多 3 轮恢复窗口，之后按空转计。
export const RESTORED_ROUNDS_PER_TODO = 3

function text(value) {
  return String(value ?? '').trim()
}

/** 当前应推进的待办：优先 in_progress，否则第一个未完成项。 */
export function activeTodoOf(todos = []) {
  const list = Array.isArray(todos) ? todos : []
  return list.find((item) => item?.status === 'in_progress') ||
    list.find((item) => item?.status !== 'completed') ||
    null
}

function normalizedEvidence(previous) {
  const out = new Map()
  const source = previous?.evidence && typeof previous.evidence === 'object' ? previous.evidence : {}
  for (const [id, keys] of Object.entries(source)) {
    const todoId = text(id)
    if (!todoId || !Array.isArray(keys)) continue
    out.set(todoId, new Set(keys.map(text).filter(Boolean)))
  }
  return out
}

function normalizedCompleted(previous) {
  const out = new Map()
  const source = previous?.completed && typeof previous.completed === 'object' ? previous.completed : {}
  for (const [id, record] of Object.entries(source)) {
    const todoId = text(id)
    if (!todoId || !record || typeof record !== 'object') continue
    out.set(todoId, {
      evidenceCount: Math.max(0, Math.floor(Number(record.evidenceCount) || 0)),
      verified: record.verified === true,
      at: Number(record.at) || 0,
    })
  }
  return out
}

/**
 * 兼容旧记录：没有 taskProgress 时返回空账本；版本不符时丢弃，
 * 因为证据签名只在同一代码版本内可比较。
 */
export function normalizeTaskProgress(previous) {
  if (!previous || typeof previous !== 'object') return null
  if (Number(previous.version) !== TASK_PROGRESS_VERSION) return null
  const idle = previous.idle && typeof previous.idle === 'object' ? previous.idle : {}
  return {
    evidence: normalizedEvidence(previous),
    completed: normalizedCompleted(previous),
    idle: {
      // 续跑/重启后重新给一个完整的空转预算：保留下来的证据继续用于去重，
      // 但不应让上一轮已经用掉的预算在“继续”后的第一次只读就立刻再次暂停。
      todoId: text(idle.todoId),
      streak: 0,
    },
    idleLimit: Math.max(1, Math.floor(Number(previous.idleLimit) || TASK_PROGRESS_IDLE_LIMIT)),
    writeRevision: Math.max(0, Math.floor(Number(previous.writeRevision) || 0)),
    confirmedAppliedPaths: Array.isArray(previous.confirmedAppliedPaths)
      ? previous.confirmedAppliedPaths.map((rel) => text(rel)).filter(Boolean)
      : [],
    lastProgressAt: Number(previous.lastProgressAt) || 0,
  }
}

/**
 * @param {{ todos?: Array<{id:string,title?:string,status:string}>, previous?: object, idleLimit?: number }} [opts]
 */
export function createTaskProgressLedger({ todos = [], previous = null, idleLimit = TASK_PROGRESS_IDLE_LIMIT } = {}) {
  const restored = normalizeTaskProgress(previous)
  const evidence = restored?.evidence || new Map()
  const completed = restored?.completed || new Map()
  const state = {
    version: TASK_PROGRESS_VERSION,
    idleLimit: restored?.idleLimit || Math.max(1, Math.floor(Number(idleLimit) || TASK_PROGRESS_IDLE_LIMIT)),
    idle: restored?.idle || { todoId: '', streak: 0 },
    writeRevision: restored?.writeRevision || 0,
    confirmedAppliedPaths: new Set(restored?.confirmedAppliedPaths || []),
    lastProgressAt: restored?.lastProgressAt || 0,
    // 每个待办已用掉的恢复轮次；只在本进程内有效。续跑时上下文本来就是空的，
    // 首次重读属于正常工作，不应继承上一轮已经花掉的额度。
    restoredRounds: new Map(),
  }

  function evidenceFor(todoId) {
    return [...(evidence.get(text(todoId)) || [])]
  }

  /** 所有待办已见过的证据：续跑时用来把“已经读过的内容”判成恢复而不是新进展。 */
  function allEvidenceKeys() {
    const keys = []
    for (const seen of evidence.values()) keys.push(...seen)
    return keys
  }

  function activeTodo(todosNow = []) {
    return activeTodoOf(todosNow)
  }

  /**
   * 记录一轮执行观察结果。调用方传入“本轮开始时”的待办 id，
   * 避免同轮 todo_write 切换步骤后把证据记到下一步。
   *
   * @returns {{
   *   activeTodoId: string,
   *   progressed: boolean,
   *   freshEvidence: string[],
   *   freshWrites: string[],
   *   freshVerification: boolean,
   *   restoredEvidence: number,
   *   idleStreak: number,
   *   idleLimit: number,
   *   shouldNudge: boolean,
   *   shouldPause: boolean,
   *   reason: string,
   * }}
   */
  function observe({
    todos: todosNow = [],
    todoId = null,
    evidenceKeys = [],
    writes = [],
    restoredEvidence = 0,
    todoAdvanced = false,
    verification = null,
  } = {}) {
    const currentId = text(todoId || activeTodo(todosNow)?.id)
    if (!currentId) {
      state.idle = { todoId: '', streak: 0 }
      return {
        activeTodoId: '',
        progressed: false,
        freshEvidence: [],
        freshWrites: [],
        freshVerification: false,
        restoredEvidence: 0,
        idleStreak: 0,
        idleLimit: state.idleLimit,
        shouldNudge: false,
        shouldPause: false,
        reason: 'no-active-todo',
      }
    }

    // 切换步骤即重新开始预算；上一步的重复证据不能拖累下一步。
    if (state.idle.todoId !== currentId) {
      state.idle = { todoId: currentId, streak: 0 }
    }

    let seen = evidence.get(currentId)
    if (!seen) {
      seen = new Set()
      evidence.set(currentId, seen)
    }

    const freshEvidence = []
    for (const key of Array.isArray(evidenceKeys) ? evidenceKeys : []) {
      const normalized = text(key)
      if (!normalized || seen.has(normalized)) continue
      seen.add(normalized)
      freshEvidence.push(normalized)
    }

    // 写入按真实内容指纹记账：同一待办重复写同一内容不算新进展。
    const freshWrites = []
    for (const write of Array.isArray(writes) ? writes : []) {
      const key = text(write?.key || (write?.path
        ? `write:${text(write.path)}:${text(write.fingerprint)}`
        : ''))
      if (!key || seen.has(key)) continue
      seen.add(key)
      freshWrites.push(key)
    }

    let freshVerification = false
    const verificationStatus = text(verification?.status)
    if (verificationStatus) {
      const key = [
        'verify',
        verificationStatus,
        text(verification?.tool),
        verification?.exitCode ?? '',
        text(verification?.command),
      ].join(':')
      if (!seen.has(key)) {
        seen.add(key)
        freshVerification = true
      }
    }

    if (seen.size > MAX_EVIDENCE_PER_TODO) {
      // 写入/验证是“这一步已经落地”的长期事实，不能被后续大量读取签名挤出账本；
      // 续跑正是靠它判断当前待办是否已应用、是否需要收口而不是重写。
      const keys = [...seen]
      const pinned = keys
        .filter((key) => key.startsWith('write:') || key.startsWith('verify:'))
        .slice(-4)
      const pinnedSet = new Set(pinned)
      const keep = [
        ...pinned,
        ...keys.filter((key) => !pinnedSet.has(key))
          .slice(-(MAX_EVIDENCE_PER_TODO - pinned.length)),
      ]
      seen.clear()
      for (const key of keep) seen.add(key)
    }

    // 已读证据被 clearStaleToolResults / compact 从窗口清空后，模型重新读取同一范围。
    // 这不是对当前待办的新知识，但也不是“重复检索同一份仍可见的结果”——
    // 把它判成空转会让本来正常的“读→压缩→再读”被误杀。只重置预算，不新增证据签名。
    const restoredCount = Array.isArray(restoredEvidence)
      ? restoredEvidence.filter(Boolean).length
      : Math.max(0, Math.floor(Number(restoredEvidence) || 0))
    const progressed = freshEvidence.length > 0 || freshWrites.length > 0 ||
      freshVerification || todoAdvanced === true
    // 恢复窗口按待办限额：交替出现「被清空的重读」和「仍可见的重读」也无法无限续期。
    const restoredUsed = state.restoredRounds.get(currentId) || 0
    const contextRestored = !progressed && restoredCount > 0 &&
      restoredUsed < RESTORED_ROUNDS_PER_TODO
    if (contextRestored) state.restoredRounds.set(currentId, restoredUsed + 1)
    const effectiveProgress = progressed || contextRestored
    if (effectiveProgress) {
      state.idle = { todoId: currentId, streak: 0 }
      state.lastProgressAt = Date.now()
    } else {
      state.idle = { todoId: currentId, streak: state.idle.streak + 1 }
    }

    const idleStreak = state.idle.streak
    return {
      activeTodoId: currentId,
      progressed: effectiveProgress,
      freshEvidence,
      freshWrites,
      freshVerification,
      restoredEvidence: contextRestored ? restoredCount : 0,
      restoredRemaining: Math.max(0, RESTORED_ROUNDS_PER_TODO - (state.restoredRounds.get(currentId) || 0)),
      idleStreak,
      idleLimit: state.idleLimit,
      shouldNudge: !effectiveProgress && idleStreak >= Math.max(1, state.idleLimit - 1),
      shouldPause: !effectiveProgress && idleStreak >= state.idleLimit,
      reason: progressed
        ? (freshEvidence.length || freshVerification ? 'new-evidence' : 'new-write')
        : contextRestored ? 'restored-context' : 'repeated-evidence',
    }
  }

  /** todo_write 后记录完成事实，供最终验收与前端回显；不改变 todos 本身。 */
  function noteTodoWrite({ todos: todosNow = [], verification = null } = {}) {
    for (const item of Array.isArray(todosNow) ? todosNow : []) {
      if (item?.status !== 'completed') continue
      const id = text(item.id)
      if (!id || completed.has(id)) continue
      completed.set(id, {
        evidenceCount: (evidence.get(id) || new Set()).size,
        verified: verification?.status === 'passed',
        at: Date.now(),
      })
    }
    return completed.size
  }

  function summary(todosNow = []) {
    const list = Array.isArray(todosNow) ? todosNow : []
    const done = list.filter((item) => item?.status === 'completed').length
    const active = activeTodo(list)
    const activeId = text(active?.id)
    const evidenceCount = activeId ? (evidence.get(activeId)?.size || 0) : 0
    return [
      `已完成 ${done}/${list.length}`,
      activeId ? `当前 ${activeId}（本步证据 ${evidenceCount} 条）` : '当前无待办',
      `空转 ${state.idle.todoId === activeId ? state.idle.streak : 0}/${state.idleLimit}`,
    ].join('，')
  }

  function snapshot({
    writeRevision = state.writeRevision,
    confirmedAppliedPaths = state.confirmedAppliedPaths,
    todos: todosNow = [],
  } = {}) {
    const evidenceObject = {}
    for (const [id, keys] of evidence) evidenceObject[id] = [...keys]
    const paths = confirmedAppliedPaths instanceof Set
      ? [...confirmedAppliedPaths]
      : Array.isArray(confirmedAppliedPaths) ? confirmedAppliedPaths : []
    return {
      version: TASK_PROGRESS_VERSION,
      idleLimit: state.idleLimit,
      idle: { ...state.idle },
      evidence: evidenceObject,
      completed: Object.fromEntries(completed),
      writeRevision: Math.max(0, Math.floor(Number(writeRevision) || 0)),
      confirmedAppliedPaths: paths.map((rel) => text(rel)).filter(Boolean),
      lastProgressAt: state.lastProgressAt,
      todos: (Array.isArray(todosNow) ? todosNow : []).map(({ id, status }) => ({
        id: text(id),
        status: text(status),
      })),
    }
  }

  return {
    version: state.version,
    idleLimit: state.idleLimit,
    get writeRevision() { return state.writeRevision },
    get confirmedAppliedPaths() { return state.confirmedAppliedPaths },
    get idle() { return { ...state.idle } },
    activeTodo,
    evidenceFor,
    allEvidenceKeys,
    observe,
    noteTodoWrite,
    summary,
    snapshot,
  }
}
