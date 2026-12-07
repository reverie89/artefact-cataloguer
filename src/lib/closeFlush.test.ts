import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createCloseFlushHandler } from "./closeFlush";

type Calls = { preventDefault: number; flush: number; destroy: number };

function harness(opts: { flush?: () => Promise<void> | void; destroy?: () => Promise<void> | void; timeoutMs?: number } = {}) {
  const calls: Calls = { preventDefault: 0, flush: 0, destroy: 0 };
  const deps = {
    flush: async () => {
      calls.flush++;
      await opts.flush?.();
    },
    destroy: async () => {
      calls.destroy++;
      await opts.destroy?.();
    },
    timeoutMs: opts.timeoutMs,
  };
  const handler = createCloseFlushHandler(deps);
  const event = { preventDefault: () => calls.preventDefault++ };
  return { calls, handler, event };
}

describe("createCloseFlushHandler", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("cancels the default close, flushes, then destroys — in that order", async () => {
    const order: string[] = [];
    const { calls, handler, event } = harness({
      flush: () => void order.push("flush"),
      destroy: () => void order.push("destroy"),
    });
    await handler(event);
    expect(order).toEqual(["flush", "destroy"]);
    expect(calls.preventDefault).toBe(1);
  });

  it("still destroys when the flush rejects", async () => {
    const { calls, handler, event } = harness({ flush: () => Promise.reject(new Error("ipc dead")) });
    await handler(event);
    expect(calls.flush).toBe(1);
    expect(calls.destroy).toBe(1);
  });

  it("destroys when the flush hangs, at the timeout", async () => {
    const { calls, handler, event } = harness({ flush: () => new Promise<void>(() => undefined), timeoutMs: 3000 });
    const done = handler(event);
    expect(calls.destroy).toBe(0);
    await vi.advanceTimersByTimeAsync(3000);
    await done;
    expect(calls.flush).toBe(1);
    expect(calls.destroy).toBe(1);
  });

  it("does not wait for the timeout when the flush lands", async () => {
    const { calls, handler, event } = harness({ timeoutMs: 3000 });
    const done = handler(event);
    await vi.advanceTimersByTimeAsync(0);
    await done;
    expect(calls.destroy).toBe(1);
    // No stray re-destroy once the (already-settled) timeout timer fires.
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls.destroy).toBe(1);
  });

  it("ignores a repeat close request while one is in flight, but still cancels it", async () => {
    let release!: () => void;
    const { calls, handler, event } = harness({ flush: () => new Promise<void>((r) => (release = r)) });
    const first = handler(event);
    await handler(event);
    expect(calls.preventDefault).toBe(2);
    expect(calls.flush).toBe(1);
    release();
    await first;
    expect(calls.destroy).toBe(1);
  });

  it("survives a failing destroy", async () => {
    const { handler, event } = harness({ destroy: () => Promise.reject(new Error("gone")) });
    await expect(handler(event)).resolves.toBeUndefined();
  });
});
