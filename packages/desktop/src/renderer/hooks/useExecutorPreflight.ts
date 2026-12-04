import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { DesktopCanvasReference, ExecutorPreflightResult } from "@planweave-ai/runtime";
import { bridge } from "../bridge";

type ExecutorPreflightState = {
  error: string | null;
  loading: boolean;
  result: ExecutorPreflightResult | null;
};

type UseExecutorPreflightArgs = {
  bridgeUnavailableMessage: string;
  cacheKey?: string | null;
  canvasRef: DesktopCanvasReference | null;
  executorName: string | null;
};

function errorMessage(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

function preflightCacheKey(
  canvasRef: DesktopCanvasReference,
  executorName: string,
  cacheKey: string | null | undefined
): string {
  return JSON.stringify({
    projectRoot: canvasRef.projectRoot,
    canvasId: canvasRef.canvasId ?? null,
    executorName,
    cacheKey: cacheKey ?? null
  });
}

export function useExecutorPreflight({
  bridgeUnavailableMessage,
  cacheKey,
  canvasRef,
  executorName
}: UseExecutorPreflightArgs) {
  const cacheRef = useRef(
    new Map<string, { requestId: number; result: ExecutorPreflightResult | null }>()
  );
  const currentCacheKeyRef = useRef<string | null>(null);
  const latestRequestIdRef = useRef(0);
  const [state, setState] = useState<ExecutorPreflightState>({
    error: null,
    loading: false,
    result: null
  });
  const currentCacheKey =
    canvasRef && executorName ? preflightCacheKey(canvasRef, executorName, cacheKey) : null;

  useLayoutEffect(() => {
    const cache = cacheRef.current;
    return () => {
      currentCacheKeyRef.current = null;
      cache.clear();
      latestRequestIdRef.current += 1;
    };
  }, []);

  useLayoutEffect(() => {
    currentCacheKeyRef.current = currentCacheKey;
    const result = currentCacheKey ? (cacheRef.current.get(currentCacheKey)?.result ?? null) : null;
    setState({ error: null, loading: false, result });
  }, [currentCacheKey]);

  const runPreflight = useCallback(async () => {
    if (!bridge) {
      setState({ error: bridgeUnavailableMessage, loading: false, result: null });
      return null;
    }
    if (!canvasRef || !executorName || !currentCacheKey) {
      setState({ error: null, loading: false, result: null });
      return null;
    }
    const requestId = ++latestRequestIdRef.current;
    const cache = cacheRef.current;
    const entry = { requestId, result: cache.get(currentCacheKey)?.result ?? null };
    cache.set(currentCacheKey, entry);
    const isCurrent = () =>
      latestRequestIdRef.current === requestId && currentCacheKeyRef.current === currentCacheKey;
    setState((current) => ({ ...current, error: null, loading: true }));
    try {
      const result = await bridge.testExecutorProfile(canvasRef, executorName);
      if (cache.get(currentCacheKey)?.requestId === requestId) entry.result = result;
      if (isCurrent()) setState({ error: null, loading: false, result });
      return result;
    } catch (caught) {
      if (cache.get(currentCacheKey)?.requestId === requestId && entry.result === null) {
        cache.delete(currentCacheKey);
      }
      if (isCurrent()) setState({ error: errorMessage(caught), loading: false, result: null });
      return null;
    }
  }, [bridgeUnavailableMessage, canvasRef, currentCacheKey, executorName]);

  return {
    ...state,
    runPreflight
  };
}
