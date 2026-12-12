import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from "react";

export type CaptureDesktopErrorClear = () => (publish?: () => void) => void;

export function useDesktopErrorState() {
  const [error, publishError] = useState<string | null>(null);
  const current = useRef<{ message: string | null; revision: number }>({
    message: null,
    revision: 0
  });
  const setError = useCallback<Dispatch<SetStateAction<string | null>>>((value) => {
    const message = typeof value === "function" ? value(current.current.message) : value;
    current.current = { message, revision: current.current.revision + 1 };
    publishError(message);
  }, []);
  const captureErrorClear = useCallback(() => {
    const captured = current.current.revision;
    return (publish?: () => void) => {
      if (current.current.revision !== captured) return;
      if (publish) publish();
      else if (current.current.message !== null) setError(null);
    };
  }, [setError]);
  return { error, setError, captureErrorClear };
}

export function captureDesktopErrorPublisher(
  captureErrorClear: CaptureDesktopErrorClear | undefined,
  publish: (message: string) => void
) {
  const current = captureErrorClear?.();
  return current ? (message: string) => current(() => publish(message)) : publish;
}
