import type { DesktopAutoRunRetrospectiveSummary } from "@planweave-ai/runtime";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from "react";
import {
  autoRunHistoryKey,
  autoRunVersionKey,
  isActiveAutoRunState,
  missingAutoRunStateError,
  usesEffectiveHistory
} from "../autoRunEvents";
import { bridge, desktopCanvasReference } from "../bridge";
import { retryProjection } from "../run/autoRunNextActions";
import type { AutoRunPublicationArgs, useAutoRunPublication } from "./useAutoRunPublication";
import type { useAutoRunSelectionGuard } from "./useAutoRunSelectionGuard";
import type { CaptureDesktopErrorClear } from "./useDesktopErrorState";

type HistoryArgs = Pick<
  AutoRunPublicationArgs,
  "autoRunState" | "selectedProject" | "selectedCanvasId" | "setError"
> &
  Pick<ReturnType<typeof useAutoRunPublication>, "published" | "clearRun"> & {
    captureSelection: ReturnType<typeof useAutoRunSelectionGuard>;
    captureErrorClear: CaptureDesktopErrorClear;
  };

export function useAutoRunHistory({
  published,
  clearRun,
  captureSelection,
  captureErrorClear,
  autoRunState,
  selectedCanvasId,
  selectedProject,
  setError
}: HistoryArgs) {
  const { localStart } = published;
  const runKey = autoRunVersionKey(autoRunState);
  const epoch = useSyncExternalStore(published.subscribe, published.historyEpoch);
  const historyOwner = useMemo(
    () => ({ captureSelection, runKey, epoch }),
    [captureSelection, runKey, epoch]
  );
  const [history, setAutoRunRetrospective] = useState<{
    owner: typeof historyOwner;
    summary: DesktopAutoRunRetrospectiveSummary;
  } | null>(null);
  const refreshing =
    history !== null &&
    history.owner !== historyOwner &&
    history.owner.captureSelection === captureSelection &&
    history.owner.runKey === runKey &&
    autoRunState !== null &&
    usesEffectiveHistory(autoRunState);
  const autoRunRetrospective =
    history && (history.owner === historyOwner || refreshing) ? history.summary : null;
  const retryReady =
    useSyncExternalStore(published.subscribeRetry, published.canRetry) && !refreshing;
  const {
    history: retryHistory,
    authorizedRef: retryRef,
    kind: retryStatus
  } = retryProjection(autoRunState, autoRunRetrospective);
  const historyKey = retryHistory && autoRunHistoryKey(retryHistory);
  const source = useMemo(
    () => ({ historyOwner, historyKey, retryRef: retryReady ? retryRef : null }),
    [historyOwner, historyKey, retryRef, retryReady]
  );
  const currentSource = useRef({ historyOwner, source, retryHistory });
  useLayoutEffect(() => {
    currentSource.current = { historyOwner, source, retryHistory };
  }, [historyOwner, source, retryHistory]);

  const loadHistory = useEffectEvent((owner: typeof historyOwner) => {
    const autoRunRunId = autoRunState?.runId;
    if (
      !bridge ||
      !selectedProject ||
      selectedCanvasId === null ||
      isActiveAutoRunState(autoRunState)
    ) {
      setAutoRunRetrospective(null);
      return;
    }
    let cancelled = false;
    const selection = owner.captureSelection();
    const unchanged = published.captureVersion(autoRunState);
    const current = () =>
      !cancelled &&
      selection.isCurrent() &&
      unchanged() &&
      published.historyEpoch() === owner.epoch &&
      currentSource.current.historyOwner === owner;
    const ref = desktopCanvasReference(selectedProject, selectedCanvasId);
    const publishErrorIfCurrent = captureErrorClear("background");
    const shouldUseLatestEffectiveRun = usesEffectiveHistory(autoRunState);
    const loadRetrospective =
      autoRunRunId && !shouldUseLatestEffectiveRun
        ? bridge.getAutoRunRetrospective(ref, autoRunRunId)
        : bridge.getLatestAutoRunRetrospective(ref);
    void loadRetrospective
      .then((summary) => {
        const decision = published.publish({
          kind: "history",
          record: summary,
          projectRoot: selectedProject.rootPath,
          canvasId: selectedCanvasId,
          current
        });
        if (decision !== "published") return;
        if (!summary) {
          setAutoRunRetrospective(null);
          return;
        }
        setAutoRunRetrospective((previous) =>
          previous?.owner === owner && previous.summary === summary ? previous : { owner, summary }
        );
      })
      .catch((caught) => {
        const decision = published.publish({ kind: "historyError", current, error: caught });
        if (
          decision !== "ignored" &&
          selection.isLatestOperation() &&
          !localStart.current?.isCurrent()
        ) {
          if (autoRunRunId && missingAutoRunStateError(caught, autoRunRunId)) {
            setAutoRunRetrospective(null);
            clearRun();
            return;
          }
          setAutoRunRetrospective(null);
          publishErrorIfCurrent(() =>
            setError(caught instanceof Error ? caught.message : String(caught))
          );
        }
      });
    return () => {
      cancelled = true;
    };
  });
  useEffect(() => loadHistory(historyOwner), [historyOwner]);

  return {
    autoRunRetrospective,
    setAutoRunRetrospective,
    retryHistory,
    retryReady,
    retryStatus,
    source,
    currentSource
  };
}
