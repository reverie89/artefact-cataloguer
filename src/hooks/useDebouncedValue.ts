import { useEffect, useState } from "react";

/** Mirror `value` with a delay: the copy only updates after `delayMs` without
 *  a change, so bursty input (a search box) drives expensive work at typing
 *  cadence instead of keystroke cadence. */
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}
