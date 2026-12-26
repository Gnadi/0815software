import { useCallback, useRef, useState } from 'react';

/**
 * One at a time: while the first click is still on its way, a second one — or
 * Enter pressed twice on a slow connection — does nothing. The state disables
 * the button; the ref catches what comes before React has drawn it.
 */
export function useBusy() {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const once = useCallback(async (work: () => Promise<unknown>): Promise<void> => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await work();
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, []);
  return { busy, once };
}
