import { act, renderHook } from "@testing-library/react";
import { useState } from "react";
import { type Mock, expect, vi } from "vitest";
import type {
  DesktopAutoRunScope,
  DesktopAutoRunState,
  DesktopBridgeApi
} from "@planweave-ai/runtime";
import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { useAutoRunControl } from "../../renderer/hooks/useAutoRunControl";
import { localStopEndpoint, target } from "./localStopEndpoint";
import {
  autoRunEvent,
  autoRunState,
  defaultAutoRunControlArgs,
  project
} from "./autoRunControlHarness";
import { deferred } from "./desktopProjectFixtures";

type SetupBridge = {
  [K in
    | "preflightAutoRunRetry"
    | "startAutoRun"
    | "stopAutoRun"
    | "getAutoRunState"
    | "onAutoRunChanged"]: Mock<DesktopBridgeApi[K]>;
};

export const context = { canvasId: "canvas-main", selectedProject: project };
export const identity = projectInstanceIdentity(project);
export const canvas = {
  projectRoot: project.rootPath,
  canvasId: context.canvasId,
  expectedIdentity: identity
};

export function createLocalStopSetup(bridge: SetupBridge) {
  return async function prepare(
    stage: "unblock" | "start",
    peer: "online" | "offline" | "local" = "offline",
    scope: DesktopAutoRunScope = target
  ) {
    const gate = deferred<void>();
    const running = autoRunState({ scope, runSessionId: "session-1" });
    const stopped = { ...running, phase: "stopped" as const };
    const initial =
      stage === "unblock"
        ? autoRunState({
            phase: "blocked",
            retryBlockVersion: "test",
            retryBlock: { ref: target.blockRef, reason: "blocked", eligible: true },
            runId: "previous",
            scope,
            currentRef: target.blockRef
          })
        : null;
    const setError = vi.fn();
    const { api, useEndpoint } = localStopEndpoint(initial, peer, setError);
    const publish = vi.fn();
    bridge.preflightAutoRunRetry.mockImplementation(async () => {
      if (stage === "unblock") await gate.promise;
      return undefined;
    });
    bridge.startAutoRun.mockImplementation(async () => {
      if (stage === "start") await gate.promise;
      return running;
    });
    bridge.getAutoRunState.mockResolvedValue(running);
    bridge.stopAutoRun.mockResolvedValue(stopped);
    const hook = renderHook(
      ({ canvasId, selectedProject }) => {
        const [state, setState] = useState<DesktopAutoRunState | null>(initial);
        const { start, canvasLocator } = useEndpoint(selectedProject, canvasId);
        return useAutoRunControl(
          defaultAutoRunControlArgs({
            selectedProject,
            selectedCanvasId: canvasId,
            canvasLocator,
            autoRunState: state,
            setAutoRunState: (next) => {
              publish(next);
              setState(next);
            },
            setError,
            startAutoRunScope: start,
            stopAutoRunScope: start.stop,
            endpointScopeCancellation: start.cancellation
          })
        );
      },
      { initialProps: context }
    );
    await act(async () => undefined);
    let pending!: Promise<void>;
    await act(async () => {
      pending = hook.result.current.startAutoRunWithScope(scope);
    });
    expect(hook.result.current.endpointScopeRunPhase).toBe("preparing");
    expect(setError).not.toHaveBeenCalled();
    if (stage === "unblock") {
      expect(bridge.preflightAutoRunRetry).toHaveBeenCalledExactlyOnceWith(
        canvas,
        expect.objectContaining({
          scope: target,
          blockRef: target.blockRef,
          version: "test",
          runVersion: "test"
        })
      );
      expect(bridge.startAutoRun).not.toHaveBeenCalled();
    } else {
      expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
      expect(bridge.startAutoRun).toHaveBeenCalledExactlyOnceWith(canvas, scope, 20, {
        tmuxEnabled: false
      });
    }
    const stop = () => act(() => hook.result.current.stopAutoRunClick());
    const release = (failure?: string) =>
      act(async () => {
        if (failure) gate.reject(new Error(failure));
        else gate.resolve();
        await pending;
      });
    const emit = (state: DesktopAutoRunState, eventType = "step_started") =>
      act(() => {
        const listener = bridge.onAutoRunChanged.mock.calls.at(-1)?.[0];
        if (!listener) throw new Error("Missing Auto Run event listener");
        listener(autoRunEvent(state, { eventType }));
      });
    return {
      ...hook,
      api,
      publish,
      setError,
      stop,
      release,
      running,
      stopped,
      emit,
      gate,
      pending
    };
  };
}
