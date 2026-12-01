/**
 * 全局秒级时钟：多个运行中气泡共用同一个 1s 定时器，而不是每个气泡各起一个。
 *
 * createSecondTicker 接受注入的调度器，便于用假时钟回归测试；默认实例给 UI 用。
 */

export type SecondTickerScheduler = {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
};

const defaultScheduler: SecondTickerScheduler = {
  set: (fn, ms) => globalThis.setInterval(fn, ms),
  clear: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
};

export function createSecondTicker(
  now: () => number,
  scheduler: SecondTickerScheduler = defaultScheduler,
) {
  const listeners = new Set<(tick: number) => void>();
  let handle: unknown = null;
  let last = now();

  function fire() {
    last = now();
    for (const fn of [...listeners]) fn(last);
  }

  return {
    get tick(): number {
      return last;
    },
    subscribe(fn: (tick: number) => void): () => void {
      listeners.add(fn);
      if (handle == null) handle = scheduler.set(fire, 1000);
      return () => {
        listeners.delete(fn);
        if (!listeners.size && handle != null) {
          scheduler.clear(handle);
          handle = null;
        }
      };
    },
    get listenerCount(): number {
      return listeners.size;
    },
  };
}

const shared = createSecondTicker(() => Date.now());

export function subscribeSecondTick(fn: (tick: number) => void): () => void {
  return shared.subscribe(fn);
}

export function getSecondTick(): number {
  return shared.tick;
}
