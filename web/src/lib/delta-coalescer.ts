/**
 * 流式增量合批：同一 requestId 的分片先累积，一帧（或注入的调度周期）内只回调一次。
 *
 * 服务端分片可能比屏幕刷新还密；逐个 setState 会让整个聊天页每 token 重渲染多次。
 * 调度器可注入，便于用假时钟做回归测试。
 */

export type CoalescerScheduler = {
  schedule: (fn: () => void) => unknown;
  cancel: (handle: unknown) => void;
};

const defaultScheduler: CoalescerScheduler = {
  schedule: (fn) => {
    if (typeof requestAnimationFrame === "function") return requestAnimationFrame(fn);
    return globalThis.setTimeout(fn, 16);
  },
  cancel: (handle) => {
    if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle as number);
    else globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export function createDeltaCoalescer(
  flush: (requestId: string, text: string) => void,
  scheduler: CoalescerScheduler = defaultScheduler,
) {
  const pending = new Map<string, { text: string; handle: unknown }>();

  function drain(requestId: string) {
    const entry = pending.get(requestId);
    if (!entry) return;
    pending.delete(requestId);
    scheduler.cancel(entry.handle);
    if (entry.text) flush(requestId, entry.text);
  }

  /**
   * 丢弃缓冲、不回调。流式回合结束时最终内容由持久化结果覆盖，若此时再补发
   * 积压分片（例如窗口后台导致 rAF 暂停、整段回复都还在 pending 里），会把
   * 已落定的回复再追加一遍，表现为整段内容重复。
   */
  function discard(requestId: string) {
    const entry = pending.get(requestId);
    if (!entry) return;
    pending.delete(requestId);
    scheduler.cancel(entry.handle);
  }

  return {
    push(requestId: string, chunk: string) {
      if (!requestId || !chunk) return;
      const entry = pending.get(requestId);
      if (entry) {
        entry.text += chunk;
        return;
      }
      pending.set(requestId, {
        text: chunk,
        handle: scheduler.schedule(() => drain(requestId)),
      });
    },
    flush: drain,
    flushAll() {
      for (const requestId of [...pending.keys()]) drain(requestId);
    },
    discard,
    discardAll() {
      for (const requestId of [...pending.keys()]) discard(requestId);
    },
    pendingCount(): number {
      return pending.size;
    },
  };
}
