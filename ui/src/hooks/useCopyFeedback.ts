import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Clipboard helper that tracks which key was recently copied (or failed) and
 * clears its timer automatically on unmount.
 */
export function useCopyFeedback<T extends string = string>(durationMs = 1500) {
  const [copiedKey, setCopiedKey] = useState<T | null>(null);
  const [errorKey, setErrorKey] = useState<T | null>(null);
  const timerRef = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimer, [clearTimer]);

  const resetFeedback = useCallback(() => {
    clearTimer();
    setCopiedKey(null);
    setErrorKey(null);
  }, [clearTimer]);

  const copy = useCallback(
    async (key: T, text: string): Promise<boolean> => {
      if (!text) return false;
      clearTimer();
      try {
        await navigator.clipboard.writeText(text);
        setErrorKey(null);
        setCopiedKey(key);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setCopiedKey(null);
        }, durationMs);
        return true;
      } catch {
        // Surface failure so WebView users know clipboard write was denied.
        setCopiedKey(null);
        setErrorKey(key);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setErrorKey(null);
        }, durationMs * 2);
        return false;
      }
    },
    [clearTimer, durationMs],
  );

  return { copiedKey, errorKey, copy, resetFeedback };
}
