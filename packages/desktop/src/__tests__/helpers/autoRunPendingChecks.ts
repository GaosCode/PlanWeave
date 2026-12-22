import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useAutoRunSelectionGuard } from "../../renderer/hooks/useAutoRunSelectionGuard";
import { afterRetryCheck } from "../../renderer/run/autoRunRetryGrant";
import { autoRunEvent, project } from "./autoRunControlHarness";
import { sequentialRuns, laterExecution } from "./autoRunHandoff";
import { deferred } from "./desktopProjectFixtures";

export function registerPendingChecks() {
  for (const kind of ["first", "last", "direct", "retry"] as const) {
    for (const exit of [
      "replace",
      "read",
      "cancel",
      "reset",
      "canvas",
      "instance",
      "unmount"
    ] as const) {
      for (const late of ["success", "failure"] as const) {
        it(`pending ${kind} ${exit} ${late}`, async () => {
          const h = sequentialRuns();
          const { coordinator, publish, a, b } = h;
          const original = { canvas: "canvas-main", instance: "home1" };
          const mount = () =>
            renderHook(
              ({ canvas, instance }) =>
                useAutoRunSelectionGuard(project.rootPath, canvas, null, instance),
              { initialProps: original }
            );
          let guard = mount();
          const ref = "T-001#B-001";
          const blocked = {
            ...a,
            phase: "blocked" as const,
            currentRef: ref,
            retryBlockVersion: "V2",
            retryBlock: { ref, eligible: true, reason: null }
          };
          const before = kind === "retry" ? blocked : a;
          if (kind === "retry") publish({ kind: "verified", summary: h.summary(before) });
          const selection = guard.result.current(true);
          const emit = (state: typeof a, eventType: string) =>
            publish({
              kind: "event",
              event: autoRunEvent(state, { eventType }),
              request: selection,
              project,
              canvasId: original.canvas
            });
          const read = (state: typeof a) =>
            publish({
              kind: "summary",
              current: coordinator.captureSummaryRead(guard.result.current().isCurrent),
              summary: { ...h.summary(state), controlOwner: state }
            });
          const grant = coordinator.retryAuthority(before, null);
          const dispatch = vi.fn();
          const old = deferred<typeof a>();
          const verify = vi.fn<Parameters<typeof coordinator.bindVerifier>[1]>();
          const unbind = coordinator.bindVerifier(selection, verify);
          try {
            if (kind === "direct") {
              emit({ ...laterExecution(h, 0.5), stepCount: 1 }, "run_started");
              for (let i = 1; i <= 35; i++) {
                const run = laterExecution(h, i);
                emit({ ...run, phase: "stopped" }, "run_stopped");
              }
              const last = verify.mock.calls.at(-1)?.[0];
              if (!last) throw Error("missing terminal check");
              publish({ kind: "failure", check: last, request: selection, error: "offline" });
              read(laterExecution(h, 0.5));
            } else if (kind === "retry")
              emit({ ...blocked, retryBlockVersion: "V3" }, "step_finish");
            else {
              emit(b, "run_started");
              if (kind === "last") {
                const first = verify.mock.calls[0][0];
                publish({
                  kind: "confirmation",
                  check: first,
                  request: selection,
                  summary: h.summary(a)
                });
              }
            }
            const check = verify.mock.calls.at(-1)?.[0];
            if (!check) throw Error("missing check");
            expect(check.purpose).toBe(
              kind === "direct" ? "active" : kind === "retry" ? "retry" : "handoff"
            );
            expect(check.retried).toBe(kind === "last" || kind === "direct");
            const success = (state: typeof a) =>
              publish({
                kind: "confirmation",
                check,
                request: selection,
                summary: h.summary(state)
              });
            const failure = () =>
              publish({ kind: "failure", check, request: selection, error: "late" });
            const result = old.promise.then(success, failure);
            if (kind === "retry") expect(grant.waiting).toBeDefined();
            const waiter =
              kind === "retry"
                ? afterRetryCheck(grant, async () => {
                    if (!grant.revoked) dispatch();
                  })
                : undefined;
            const next = laterExecution(h, 40);
            const count = verify.mock.calls.length;
            if (exit === "replace" && kind === "retry") {
              const replacement = coordinator.retryAuthority(blocked, null);
              expect(grant.revoked).toBe(true);
              expect(replacement.revoked).toBe(false);
              read(next);
              expect(replacement.revoked).toBe(true);
            } else if (exit === "replace") {
              emit(next, "run_started");
              expect(verify).toHaveBeenCalledTimes(count + 1);
              const replacement = verify.mock.calls[count][0];
              publish({
                kind: "confirmation",
                check: replacement,
                request: selection,
                summary: h.summary(next)
              });
            } else {
              if (exit === "reset") publish({ kind: "reset" });
              if (exit === "cancel") {
                grant.release();
                guard.result.current(true);
              }
              if (exit === "canvas") guard.rerender({ ...original, canvas: "canvas-other" });
              if (exit === "instance") guard.rerender({ ...original, instance: "home2" });
              if (exit === "unmount") {
                guard.unmount();
                guard = mount();
              }
              coordinator.retireExpiredContext();
              if (exit === "canvas") guard.rerender(original);
              if (!selection.isCurrent()) coordinator.bindVerifier(guard.result.current(), verify);
              read(next);
            }
            expect(coordinator.current).toEqual(next);
            expect(grant.waiting).toBeUndefined();
            await waiter;
            expect(dispatch).not.toHaveBeenCalled();
            const authority = coordinator.commandAuthority("stop", next, () =>
              guard.result.current()
            );
            expect(authority?.prepare(next)).toBe("dispatch");
            authority?.release();
            const published = h.trace.length;
            if (late === "success") old.resolve(check.target);
            else old.reject(Error("late"));
            expect(await result).toBe("ignored");
            expect(success(check.target)).toBe("ignored");
            expect(failure()).toBe("ignored");
            expect(h.trace).toHaveLength(published);
            expect(coordinator.current).toEqual(next);
            expect(dispatch).not.toHaveBeenCalled();
          } finally {
            grant.release();
            old.resolve(a);
            unbind();
            guard.unmount();
          }
        });
      }
    }
  }
}
