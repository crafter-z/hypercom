import { useCallback, useEffect, useRef, useState } from 'react';
import { writeClipboardText } from '../../../utils/clipboard';
import { notifyError } from '../../../stores/useToastStore';

/**
 * Manages transient clipboard-copy feedback keyed by control identifier,
 * clearing pending timers automatically on unmount or subsequent copies.
 */
export function useCopyFeedback(durationMs = 1500): {
  copiedKey: string | null;
  copyText: (key: string, text: string) => Promise<void>;
} {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const copyText = useCallback(async (key: string, text: string) => {
    try {
      await writeClipboardText(text);
      setCopiedKey(key);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopiedKey((cur) => (cur === key ? null : cur));
      }, durationMs);
    } catch (err) {
      notifyError(err);
    }
  }, [durationMs]);

  return { copiedKey, copyText };
}
