import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from "react";

type ErrorSource = "foreground" | "background" | "backgroundIfClear";
type OnErrorPublished = (replace: (message: string | null) => void) => void;
export type CaptureDesktopErrorClear = (
  source?: ErrorSource
) => (publish?: () => void, onPublished?: OnErrorPublished) => void;

export function useDesktopErrorState() {
  const [error, publishError] = useState<string | null>(null);
  const sequence = useRef(0);
  const publishingOrder = useRef<number | undefined>(undefined);
  const current = useRef<{ message: string | null; order: number }>({
    message: null,
    order: 0
  });
  const setError = useCallback<Dispatch<SetStateAction<string | null>>>((value) => {
    const message = typeof value === "function" ? value(current.current.message) : value;
    current.current = { message, order: publishingOrder.current ?? ++sequence.current };
    publishError(message);
  }, []);
  const captureErrorClear = useCallback(
    (source?: ErrorSource) => {
      let captured = current.current;
      const order = source === "foreground" ? ++sequence.current : captured.order;
      return (publish?: () => void, onPublished?: OnErrorPublished) => {
        const previous = current.current;
        if (source === "backgroundIfClear" && previous.message !== null) return;
        if (publish && source === "foreground" ? previous.order > order : previous !== captured)
          return;
        const outer = publishingOrder.current;
        publishingOrder.current = source ? order : undefined;
        try {
          if (publish) {
            publish();
            const published = current.current;
            if (published !== previous && onPublished) {
              onPublished((message) => {
                if (current.current !== published) return;
                published.message = message;
                publishError(message);
              });
            }
            if (source === "background") captured = current.current;
          } else if (previous.message !== null) setError(null);
        } finally {
          publishingOrder.current = outer;
        }
      };
    },
    [setError]
  );
  return { error, setError, captureErrorClear };
}

export function captureDesktopErrorPublisher<Message extends string | null>(
  captureErrorClear: CaptureDesktopErrorClear | undefined,
  publish: (message: Message) => void,
  source: ErrorSource = "background"
) {
  const current = captureErrorClear?.(source);
  return current ? (message: Message) => current(() => publish(message)) : publish;
}
