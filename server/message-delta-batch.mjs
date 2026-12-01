/**
 * 流式文本合批：模型分片可能远密于屏幕刷新。
 * 同一 requestId 的增量在 ~1 帧内合并成一次广播，减少 WS 帧与客户端事件分发。
 *
 * 纯逻辑 + 注入调度器，便于用假时钟回归测试。
 */
export const DEFAULT_FLUSH_MS = 16

export function createDeltaBatcher({
  flushMs = DEFAULT_FLUSH_MS,
  schedule = setTimeout,
  cancel = clearTimeout,
} = {}) {
  /** @type {Map<string, { text: string, emit: (text: string) => void, timer: any }>} */
  const queues = new Map()

  /**
   * 把分片加入指定 requestId 的缓冲；首次加入时启动一次 flush 定时器。
   * @param {(text: string) => void} emit 合并后一次发送
   */
  function push(emit, requestId, chunk) {
    const key = String(requestId || '')
    const text = String(chunk || '')
    if (!key || !text) return
    const existing = queues.get(key)
    if (existing) {
      existing.text += text
      existing.emit = emit
      return
    }
    const entry = { text, emit, timer: null }
    entry.timer = schedule(() => flush(key), flushMs)
    if (typeof entry.timer?.unref === 'function') entry.timer.unref()
    queues.set(key, entry)
  }

  /** 立即发送该 requestId 的缓冲（工具事件 / 回合结束前调用，保证顺序）。 */
  function flush(requestId) {
    const key = String(requestId || '')
    const entry = queues.get(key)
    if (!entry) return
    queues.delete(key)
    if (entry.timer != null) cancel(entry.timer)
    if (entry.text) entry.emit(entry.text)
  }

  function flushAll() {
    for (const key of [...queues.keys()]) flush(key)
  }

  return {
    push,
    flush,
    flushAll,
    pendingCount: () => queues.size,
  }
}
