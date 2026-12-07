import { useState } from "react";

/** The "tint the target while its confirm dialog is open" state. `run` marks
 *  `key` confirming for the awaited action's whole life — the dialog counts,
 *  and either answer settles the flag. `confirming` holds the marked key, so
 *  a surface tints its target with `confirming === target.key` (use the key
 *  type `null`-safe even for single-target surfaces like a result row). One
 *  implementation for every confirming-delete surface, so the tint can't
 *  outlive or drop the dialog. */
export function useConfirmingTarget<K>() {
  const [confirming, setConfirming] = useState<K | null>(null);
  const run = async <R,>(key: K, action: () => Promise<R>): Promise<R> => {
    setConfirming(key);
    try {
      return await action();
    } finally {
      setConfirming(null);
    }
  };
  return { confirming, run };
}
