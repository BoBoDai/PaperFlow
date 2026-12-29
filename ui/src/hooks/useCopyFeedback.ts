import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Clipboard helper that tracks which key was recently copied and clears its
 * timer automatically on unmount.
 */
export function useCopyFeedback<T extends string = string>(durationMs = 1500) {
  const [copiedKey, setCopiedKey] = useState<T | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const copy = useCallback(
    async (key: T, text: string) => {
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        setCopiedKey(key);
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
        }
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setCopiedKey(null);
        }, durationMs);
      } catch {
        // Clipboard access may be unavailable; leave text selectable.
      }
    },
    [durationMs],
  );

  return { copiedKey, copy };
}
