// Close interception for durable settings persistence. The renderer owns all
// settings.json writes (lib/store.ts), so a window close that tears the webview
// down mid-save silently drops the write. The `pagehide` flush can't prevent
// this — during teardown its own macrotask and IPC never complete — while the
// close-requested handler runs before teardown and can hold the close, flush,
// then destroy.

export interface CloseFlushDeps {
  /** Persist pending state; resolves once the write is durable. */
  flush: () => Promise<void>;
  /** Tear the window down, bypassing close-requested (close() would re-enter). */
  destroy: () => Promise<void> | void;
  /** Bound on the flush: past it the close proceeds anyway. */
  timeoutMs?: number;
}

/** Build the `onCloseRequested` callback. Always cancels the default close —
 *  also on repeat requests while a close is already in flight, whose default
 *  action would otherwise race the pending flush — then flushes bounded by
 *  `timeoutMs` and destroys. A failed, hung, or timed-out flush must never
 *  trap the user in the window: destroy proceeds regardless, and the startup
 *  reconciliations remain the backstop for whatever didn't land. */
export function createCloseFlushHandler({ flush, destroy, timeoutMs = 3000 }: CloseFlushDeps) {
  let closing = false;
  return async (event: { preventDefault(): void }): Promise<void> => {
    event.preventDefault();
    if (closing) return;
    closing = true;
    try {
      await Promise.race([
        flush(),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error(`close flush exceeded ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
    } catch {
      // Flush failure (or timeout) is not the user's problem to wait on.
    }
    try {
      await destroy();
    } catch {
      // The window may already be gone (native close path racing us).
    }
    closing = false;
  };
}
