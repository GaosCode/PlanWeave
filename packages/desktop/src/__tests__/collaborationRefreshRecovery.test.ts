import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import {
  exampleActivityListPage,
  exampleAssignmentProjection,
  exampleCommentProjection,
  exampleObserverCatchupRequired,
  exampleObserverEvent
} from "@planweave-ai/collaboration-protocol/fixtures/collaboration";
import { commentIdSchema } from "@planweave-ai/collaboration-protocol/core/primitives";
import { activityRecordSchema } from "@planweave-ai/collaboration-protocol/activity/comments";
import { CollaborationReadModelController } from "../renderer/collaboration/CollaborationReadModelController";
import { workItemKey } from "../shared/collaborationReadModels";
import { scopedProjectFixture } from "./helpers/collaborationOperationScopeFixture";
import { createMockApi, idleStatus } from "./helpers/collaborationReadModelFixtures";

const project = scopedProjectFixture({
  profileId: "profile-demo-001",
  projectId: "project-demo-001"
});
const workItem = exampleAssignmentProjection.workItem;
const timeout = (code: string) => ({ kind: "timeout", code, message: code, retryable: true });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function fixture() {
  const mock = createMockApi();
  const controller = new CollaborationReadModelController({ api: mock.api });
  await controller.setActiveProject(project);
  const authority = vi.mocked(mock.api.getCollaborationWorkAuthority);
  function event(
    kind: "activity" | "remote_run" | "membership" | "assignment" | "invitation",
    cursor: number
  ) {
    const { workItem: ref, ...base } = exampleObserverEvent;
    mock.signalListeners[0]!({
      type: "human.observer.event",
      profileId: project.profileId,
      projectId: project.projectId,
      event: {
        ...base,
        kind,
        cursor,
        previousCursor: cursor - 1,
        ...(kind === "remote_run" ? { workItem: ref } : {})
      }
    });
  }
  function expire() {
    const status = idleStatus();
    mock.statusListeners[0]!({
      ...status,
      session: {
        ...status.session,
        phase: "error",
        detail: "observer:auth_expired",
        lastErrorCode: "human_device_expired"
      }
    });
  }
  return {
    ...mock,
    controller,
    authority,
    event,
    expire,
    snapshot: () => controller.getSnapshot()
  };
}

describe("collaboration resource recovery", () => {
  it.each([
    "activity",
    "authority"
  ] as const)("preserves an unresolved %s error when the other resource recovers", async (first) => {
    const f = await fixture();
    try {
      const data = await f.controller.ensureWorkAuthority(workItem);
      if (!data) throw new Error("Missing work authority");
      const authority = deferred<typeof data>(),
        activity = deferred<typeof exampleActivityListPage>();
      f.authority.mockReturnValueOnce(authority.promise);
      f.listActivity.mockReturnValueOnce(activity.promise);
      f.event("membership", 1);
      f.event("activity", 2);
      const second = first === "activity" ? "authority" : "activity";
      const reads = { activity, authority };
      reads[first].reject(timeout(first));
      await setImmediate();
      reads[second].reject(timeout(second));
      await setImmediate();
      expect(f.snapshot().lastError?.code).toBe(second);
      const replay = async (owner: string) => {
        if (owner === "activity") f.event("activity", 2);
        else f.event("membership", 1);
        await setImmediate();
      };
      await replay(second);
      expect(f.snapshot().lastError?.code).toBe(first);
      expect(f.snapshot().syncPhase).not.toBe("ready");
      await replay(first);
      expect(f.snapshot()).toMatchObject({
        syncPhase: "ready",
        lastError: null,
        loadingKinds: [],
        observerCursor: 2
      });
    } finally {
      f.controller.dispose();
    }
  });

  it("leaves an activity failure visible after a successful independent assignment mutation", async () => {
    const f = await fixture();
    try {
      f.listActivity.mockRejectedValueOnce(timeout("activity"));
      f.event("activity", 2);
      await setImmediate();
      await f.controller.updateAssignment({
        workItem,
        expectedRevision: 1,
        target: { kind: "unassigned" }
      });
      expect(f.snapshot()).toMatchObject({
        syncPhase: "degraded",
        lastError: { code: "activity" }
      });
    } finally {
      f.controller.dispose();
    }
  });

  it.each([
    "success",
    "failure"
  ] as const)("waits for the latest member authority after an incomplete aggregate (%s)", async (outcome) => {
    const f = await fixture();
    try {
      const data = await f.controller.ensureWorkAuthority(workItem);
      if (!data) throw new Error("Missing work authority");
      const original = deferred<typeof exampleActivityListPage>();
      const next = deferred<typeof exampleActivityListPage>();
      f.listActivity.mockReturnValueOnce(original.promise).mockReturnValueOnce(next.promise);
      const manual = f.controller.refreshAuthoritative();
      await setImmediate();
      f.event("activity", 2);
      original.resolve(exampleActivityListPage);
      await expect(manual).resolves.toEqual({ status: "incomplete" });
      const latest = deferred<typeof data>();
      f.authority.mockReturnValueOnce(latest.promise);
      f.event("membership", 3);
      next.resolve(exampleActivityListPage);
      await setImmediate();
      expect(f.snapshot().syncPhase).toBe("loading");
      expect(f.snapshot().observerCursor).toBe(2);
      if (outcome === "success") latest.resolve(data);
      else latest.reject(timeout("authority"));
      await setImmediate();
      if (outcome === "failure") {
        expect(f.snapshot()).toMatchObject({ observerCursor: 2, lastError: { code: "authority" } });
        f.event("membership", 3);
        await setImmediate();
      }
      expect(f.snapshot()).toMatchObject({
        syncPhase: "ready",
        lastError: null,
        loadingKinds: [],
        observerCursor: 3
      });
    } finally {
      f.controller.dispose();
    }
  });

  it.each([
    "membership",
    "assignment",
    "authority",
    "aggregate"
  ] as const)("protects the expired session reason against late %s errors", async (kind) => {
    const f = await fixture();
    try {
      const pending = deferred<never>();
      let completion: Promise<unknown> | undefined;
      if (kind === "authority") {
        f.authority.mockReturnValueOnce(pending.promise);
        completion = expect(f.controller.ensureWorkAuthority(workItem)).rejects.toMatchObject({
          code: "late"
        });
      } else if (kind === "aggregate") {
        f.listMembers.mockReturnValueOnce(pending.promise);
        completion = f.controller.refreshAuthoritative();
      } else {
        (kind === "membership" ? f.listMembers : f.listAssignments).mockReturnValueOnce(
          pending.promise
        );
        f.event(kind, 1);
      }
      await setImmediate();
      f.expire();
      pending.reject({ ...timeout("late"), kind: kind === "membership" ? "forbidden" : "timeout" });
      await completion;
      await setImmediate();
      expect(f.snapshot()).toMatchObject({
        syncPhase: "auth_expired",
        lastError: { code: "human_device_expired" },
        loadingKinds: []
      });
    } finally {
      f.controller.dispose();
    }
  });

  it.each([
    "activity",
    "remote_run"
  ] as const)("clears a failed manual activity read on a successful %s replacement", async (kind) => {
    const f = await fixture();
    try {
      const old = deferred<typeof exampleActivityListPage>();
      f.listActivity.mockReturnValueOnce(old.promise).mockRejectedValueOnce(timeout("manual"));
      f.event(kind, 2);
      await expect(f.controller.refreshAuthoritative()).resolves.toMatchObject({
        status: "failed"
      });
      old.resolve(exampleActivityListPage);
      await setImmediate();
      expect(f.snapshot()).toMatchObject({ lastError: { code: "manual" }, observerCursor: 0 });
      f.event(kind, 2);
      await setImmediate();
      expect(f.snapshot()).toMatchObject({
        syncPhase: "ready",
        lastError: null,
        observerCursor: 2,
        loadingKinds: []
      });
    } finally {
      f.controller.dispose();
    }
  });

  it.each([
    "canvas",
    "catchup"
  ] as const)("keeps an expired reason across a same-session %s reload", async (kind) => {
    const f = await fixture();
    try {
      f.expire();
      if (kind === "canvas") await f.controller.setActiveProject({ ...project, canvasId: "other" });
      else {
        f.signalListeners[0]!({
          type: "human.observer.catchup_required",
          profileId: project.profileId,
          projectId: project.projectId,
          reason: exampleObserverCatchupRequired.reason,
          resumeCursor: exampleObserverCatchupRequired.resumeCursor,
          droppedThroughCursor: exampleObserverCatchupRequired.droppedThroughCursor
        });
        await setImmediate();
      }
      expect(f.snapshot()).toMatchObject({
        syncPhase: "auth_expired",
        lastError: { code: "human_device_expired" }
      });
      await f.controller.setActiveProject({
        ...project,
        operationScope: {
          ...project.operationScope,
          sessionId: "00000000-0000-4000-8000-000000000002"
        }
      });
      expect(f.snapshot()).toMatchObject({ syncPhase: "ready", lastError: null });
    } finally {
      f.controller.dispose();
    }
  });

  it("retains an activity failure hidden behind a member failure until both are covered", async () => {
    const f = await fixture();
    try {
      f.listActivity.mockRejectedValueOnce(timeout("activity"));
      f.listMembers.mockRejectedValueOnce(timeout("members"));
      await expect(f.controller.refreshAuthoritative()).resolves.toMatchObject({
        status: "failed"
      });
      expect(f.controller.captureActivityRecovery(project.operationScope)?.error.code).toBe(
        "activity"
      );
      f.event("membership", 1);
      await setImmediate();
      expect(f.snapshot().lastError?.code).toBe("activity");
      expect(f.snapshot().syncPhase).not.toBe("ready");
      f.event("activity", 2);
      await setImmediate();
      expect(f.snapshot()).toMatchObject({ syncPhase: "ready", lastError: null });
    } finally {
      f.controller.dispose();
    }
  });

  it("retires a captured retry after a project round trip even when another activity fails", async () => {
    const f = await fixture();
    try {
      f.listActivity.mockRejectedValueOnce(timeout("activity"));
      f.event("activity", 1);
      await setImmediate();
      const retry = f.controller.captureActivityRecovery(project.operationScope);
      if (!retry) throw new Error("Missing initial failure");
      await f.controller.setActiveProject(
        scopedProjectFixture({ profileId: project.profileId, projectId: "project-b" })
      );
      expect(f.controller.captureActivityRecovery(project.operationScope)).toBeNull();
      f.listActivity.mockRejectedValueOnce(timeout("current"));
      await f.controller.setActiveProject(project);
      const before = f.listActivity.mock.calls.length;
      await retry.retry();
      expect(f.listActivity).toHaveBeenCalledTimes(before);
      expect(f.controller.captureActivityRecovery(project.operationScope)?.error.code).toBe(
        "current"
      );
    } finally {
      f.controller.dispose();
    }
  });

  it("scopes an activity retry to the failed request and admits only one refresh", async () => {
    const f = await fixture();
    try {
      const recovery = () => f.controller.captureActivityRecovery(project.operationScope);
      f.listMembers.mockRejectedValueOnce(timeout("members"));
      f.event("membership", 1);
      await setImmediate();
      expect(recovery()).toBeNull();
      f.listActivity.mockRejectedValueOnce(timeout("activity"));
      f.event("activity", 2);
      await setImmediate();
      expect(
        f.controller.captureActivityRecovery({
          ...project.operationScope,
          sessionId: "another-session"
        })
      ).toBeNull();
      const failed = recovery();
      if (!failed) throw new Error("Missing current activity error");
      expect(failed.error.code).toBe("activity");
      const retry = deferred<typeof exampleActivityListPage>();
      f.listActivity.mockReturnValueOnce(retry.promise);
      const first = failed.retry();
      const second = failed.retry();
      await setImmediate();
      expect(recovery()?.pending).toBe(true);
      expect(f.listActivity).toHaveBeenCalledTimes(3);
      retry.resolve(exampleActivityListPage);
      await Promise.all([first, second]);
      expect(recovery()).toBeNull();
      await failed.retry();
      expect(f.listActivity).toHaveBeenCalledTimes(3);
      f.listActivity.mockRejectedValueOnce(timeout("latest"));
      f.event("activity", 3);
      await setImmediate();
      const beforeExpiry = recovery();
      if (!beforeExpiry) throw new Error("Missing activity error before expiry");
      f.expire();
      expect(recovery()).toBeNull();
      await beforeExpiry.retry();
      expect(f.listActivity).toHaveBeenCalledTimes(4);
    } finally {
      f.controller.dispose();
    }
  });

  it.each([
    511, 128
  ])("finishes manual cursor recovery at the %i boundary before another event", async (count) => {
    const f = await fixture();
    try {
      for (let i = 1; i <= count; i++) {
        if (count === 128) f.listActivity.mockRejectedValueOnce(timeout("activity"));
        if (count === 128 && i === count)
          f.listActivity.mockRejectedValueOnce(timeout("automatic"));
        f.event(count === 128 ? "activity" : "invitation", i);
        await setImmediate();
      }
      if (count === 511) {
        f.listActivity.mockRejectedValueOnce(timeout("activity"));
        f.event("activity", 512);
        await setImmediate();
      }
      const cursor = count === 511 ? 512 : 128;
      expect(f.snapshot().lastError?.code).toBe(count === 511 ? "activity" : "automatic");
      const before = f.listActivity.mock.calls.length;
      await f.controller.refreshAuthoritative();
      await setImmediate();
      const after = f.listActivity.mock.calls.length;
      expect(after - before).toBeLessThanOrEqual(2);
      expect(f.snapshot()).toMatchObject({
        observerCursor: cursor,
        syncPhase: "ready",
        lastError: null,
        loadingKinds: []
      });
      f.event("activity", cursor);
      f.event("invitation", cursor + 1);
      await setImmediate();
      expect(f.listActivity).toHaveBeenCalledTimes(after);
    } finally {
      f.controller.dispose();
    }
  });

  it.each([
    "succeeded",
    "failed",
    "interrupted"
  ] as const)("keeps a same-time %s record on initial load and fallback", async (status) => {
    const record = (type: string) =>
      activityRecordSchema.parse({
        projectId: project.projectId,
        activityId: type,
        type: `remote_run_${type}`,
        source: { kind: "remote_run", sourceId: "dispatch" },
        summary: { headline: type, dispatchId: "dispatch" },
        subjects: [],
        workItem,
        occurredAt: exampleObserverEvent.occurredAt
      });
    const ended = record(status),
      started = record("started");
    const mock = createMockApi({ activity: { items: [ended, started], nextCursor: null } });
    const controller = new CollaborationReadModelController({ api: mock.api });
    try {
      await controller.setActiveProject(project);
      expect(controller.getSnapshot().remoteRunsByDispatchId.dispatch?.status).toBe(status);
      for (const [cursor, items] of [
        [1, [started, ended]],
        [2, [ended, started]]
      ] as const) {
        mock.listActivity.mockResolvedValueOnce({ items, nextCursor: null });
        mock.signalListeners[0]!({
          type: "human.observer.event",
          profileId: project.profileId,
          projectId: project.projectId,
          event: { ...exampleObserverEvent, kind: "remote_run", cursor, previousCursor: cursor - 1 }
        });
        await setImmediate();
        expect(controller.getSnapshot().remoteRunsByDispatchId.dispatch?.status).toBe(status);
      }
      expect(mock.listActivity).toHaveBeenCalledTimes(3);
    } finally {
      controller.dispose();
    }
  });
});

describe("collaboration access and conflict recovery", () => {
  const otherItem = { kind: "task", canvasId: workItem.canvasId, taskId: "T-099" } as const;
  const command = { workItem, expectedRevision: 0, principal: null };
  const conflict = { ...timeout("revision_conflict"), kind: "conflict" };
  const denied = {
    kind: "forbidden",
    code: "work_item_forbidden",
    message: "Denied",
    retryable: false
  };
  async function reject(f: Awaited<ReturnType<typeof fixture>>) {
    vi.mocked(f.api.updateCollaborationResponsibility).mockRejectedValueOnce(conflict);
    await expect(f.controller.updateResponsibility(command)).resolves.toBeNull();
  }

  it.each([
    "timeout",
    "auth",
    "forbidden"
  ] as const)("keeps a current activity %s rejection across other successful writes and authority reads", async (kind) => {
    const f = await fixture();
    try {
      const initial = await f.controller.ensureWorkAuthority(workItem);
      if (!initial) throw new Error("Missing authority");
      await reject(f);
      const authority = deferred<typeof initial>();
      f.authority.mockReturnValueOnce(authority.promise);
      const error = {
        kind,
        code: kind === "auth" ? "human_device_expired" : `activity-${kind}`,
        message: kind,
        retryable: kind === "timeout"
      };
      f.listActivity.mockRejectedValueOnce(error);
      f.event("membership", 1);
      f.event("activity", 2);
      await setImmediate();
      const recovery = () => f.controller.captureActivityRecovery(project.operationScope);
      if (kind === "timeout") expect(recovery()).toMatchObject({ error, pending: false });
      authority.resolve(initial);
      await setImmediate();
      await f.controller.updateAssignment({
        workItem,
        expectedRevision: 1,
        target: { kind: "unassigned" }
      });
      if (kind === "timeout") {
        expect(recovery()).toMatchObject({ error, pending: false });
        expect(f.snapshot()).toMatchObject({ syncPhase: "stale_conflict", lastError: conflict });
        await recovery()?.retry();
        expect(f.snapshot()).toMatchObject({
          syncPhase: "ready",
          lastError: null,
          observerCursor: 2
        });
      } else {
        expect(f.snapshot()).toMatchObject({
          syncPhase: kind === "auth" ? "auth_expired" : "forbidden",
          lastError: error
        });
        if (kind === "forbidden") {
          await expect(f.controller.refreshAuthoritative()).resolves.toEqual({ status: "applied" });
          expect(f.snapshot()).toMatchObject({
            syncPhase: "ready",
            lastError: null,
            observerCursor: 2,
            loadingKinds: []
          });
          expect(f.listActivity).toHaveBeenCalledTimes(3);
          expect(f.api.updateCollaborationResponsibility).toHaveBeenCalledTimes(1);
        }
      }
    } finally {
      f.controller.dispose();
    }
  });

  it.each([
    "conflict-first",
    "denial-first"
  ] as const)("recovers a covered conflict and authority denial in a single refresh (%s)", async (order) => {
    const f = await fixture();
    try {
      if (order === "conflict-first") await reject(f);
      f.authority.mockRejectedValueOnce(denied);
      await expect(f.controller.ensureWorkAuthority(workItem)).rejects.toMatchObject(denied);
      if (order === "denial-first") await reject(f);
      expect(f.snapshot()).toMatchObject({ syncPhase: "forbidden", lastError: denied });
      await expect(f.controller.refreshAuthoritative()).resolves.toEqual({ status: "applied" });
      expect(f.snapshot()).toMatchObject({ syncPhase: "ready", lastError: null, loadingKinds: [] });
      expect(f.authority).toHaveBeenCalledTimes(2);
      expect(f.listActivity).toHaveBeenCalledTimes(2);
      expect(f.api.updateCollaborationResponsibility).toHaveBeenCalledTimes(1);
      expect(Object.values(f.snapshot().mutationsById)).toMatchObject([
        { kind: "responsibility", status: "rejected", errorCode: conflict.code }
      ]);
    } finally {
      f.controller.dispose();
    }
  });

  it.each([
    "untracked",
    "replacement",
    "expired"
  ] as const)("retains the %s failure after a masked conflict becomes visible during refresh", async (remaining) => {
    const f = await fixture();
    try {
      const write = vi.mocked(f.api.updateCollaborationResponsibility);
      const other = { ...conflict, message: "Another conflict" };
      if (remaining === "untracked") {
        write.mockRejectedValueOnce(other);
        await f.controller.updateResponsibility({ ...command, workItem: otherItem });
      }
      await reject(f);
      f.authority.mockRejectedValueOnce(denied);
      await expect(f.controller.ensureWorkAuthority(workItem)).rejects.toMatchObject(denied);
      const activity = deferred<typeof exampleActivityListPage>();
      f.listActivity.mockReturnValueOnce(activity.promise);
      const refresh = f.controller.refreshAuthoritative();
      await setImmediate();
      expect(f.snapshot()).toMatchObject({ syncPhase: "stale_conflict", lastError: conflict });
      if (remaining === "replacement") {
        write.mockRejectedValueOnce(other);
        await f.controller.updateResponsibility(command);
      }
      if (remaining === "expired") f.expire();
      activity.resolve(exampleActivityListPage);
      await refresh;
      if (remaining === "expired")
        expect(f.snapshot()).toMatchObject({
          syncPhase: "auth_expired",
          lastError: { code: "human_device_expired" }
        });
      else
        expect(f.snapshot()).toMatchObject({
          syncPhase: "stale_conflict",
          lastError: other,
          loadingKinds: []
        });
      expect(write).toHaveBeenCalledTimes(remaining === "expired" ? 1 : 2);
    } finally {
      f.controller.dispose();
    }
  });

  it("keeps a newer conflict past a previously started refresh and write", async () => {
    const f = await fixture();
    try {
      const initial = await f.controller.ensureWorkAuthority(workItem);
      if (!initial) throw new Error("Missing authority");
      const activity = deferred<typeof exampleActivityListPage>();
      f.listActivity.mockReturnValueOnce(activity.promise);
      const refresh = f.controller.refreshAuthoritative();
      await setImmediate();
      const write = deferred<typeof initial.responsibility>();
      vi.mocked(f.api.updateCollaborationResponsibility).mockReturnValueOnce(write.promise);
      const older = f.controller.updateResponsibility(command);
      await reject(f);
      activity.resolve(exampleActivityListPage);
      await refresh;
      expect(f.snapshot()).toMatchObject({ syncPhase: "stale_conflict", lastError: conflict });
      write.resolve(initial.responsibility);
      await older;
      expect(f.snapshot()).toMatchObject({ syncPhase: "stale_conflict", lastError: conflict });
      f.authority.mockRejectedValueOnce(denied);
      await expect(f.controller.refreshAuthoritative()).resolves.toMatchObject({
        status: "failed"
      });
      expect(f.snapshot()).toMatchObject({ syncPhase: "forbidden", lastError: denied });
      await f.controller.ensureWorkAuthority(workItem);
      await expect(f.controller.refreshAuthoritative()).resolves.toEqual({ status: "applied" });
      expect(f.snapshot()).toMatchObject({ syncPhase: "ready", lastError: null });
      expect(Object.values(f.snapshot().mutationsById)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: "rejected", errorCode: "revision_conflict" })
        ])
      );
    } finally {
      f.controller.dispose();
    }
  });

  it("does not resolve an untracked role conflict through another item's projections", async () => {
    const f = await fixture();
    try {
      await f.controller.ensureWorkAuthority(otherItem);
      await reject(f);
      await f.controller.refreshAuthoritative();
      expect(f.snapshot()).toMatchObject({ syncPhase: "stale_conflict", lastError: conflict });
      await f.controller.ensureWorkAuthority(workItem);
      await expect(f.controller.refreshAuthoritative()).resolves.toEqual({ status: "applied" });
      expect(f.snapshot()).toMatchObject({ syncPhase: "ready", lastError: null });
    } finally {
      f.controller.dispose();
    }
  });

  it.each([
    "resource",
    "session"
  ] as const)("distinguishes a %s denial when the same authority becomes readable", async (source) => {
    const f = await fixture();
    try {
      f.authority.mockRejectedValueOnce(denied);
      await expect(f.controller.ensureWorkAuthority(workItem)).rejects.toMatchObject(denied);
      await f.controller.ensureWorkAuthority(otherItem);
      expect(f.snapshot()).toMatchObject({ syncPhase: "forbidden", lastError: denied });
      const activity = deferred<never>();
      f.listActivity.mockReturnValueOnce(activity.promise);
      f.event("activity", 1);
      await setImmediate();
      if (source === "session") {
        const status = idleStatus();
        f.statusListeners[0]!({
          ...status,
          session: { ...status.session, phase: "error", lastErrorCode: "session_forbidden" }
        });
      }
      activity.reject(timeout("activity"));
      await setImmediate();
      const recovery = () => f.controller.captureActivityRecovery(project.operationScope);
      if (source === "resource") expect(recovery()?.error.code).toBe("activity");
      else expect(recovery()).toBeNull();
      await f.controller.ensureWorkAuthority(workItem);
      if (source === "resource")
        expect(f.snapshot()).toMatchObject({
          syncPhase: "degraded",
          lastError: { code: "activity" }
        });
      await expect(f.controller.refreshAuthoritative()).resolves.toEqual({ status: "applied" });
      if (source === "session")
        expect(f.snapshot()).toMatchObject({
          syncPhase: "forbidden",
          lastError: { code: "session_forbidden" }
        });
      else expect(f.snapshot()).toMatchObject({ syncPhase: "ready", lastError: null });
    } finally {
      f.controller.dispose();
    }
  });

  it("ignores a retired session's late authentication error after a new conflict", async () => {
    const f = await fixture();
    try {
      const old = deferred<never>();
      f.listActivity.mockReturnValueOnce(old.promise);
      f.event("activity", 1);
      await setImmediate();
      await f.controller.setActiveProject({
        ...project,
        operationScope: {
          ...project.operationScope,
          sessionId: "00000000-0000-4000-8000-000000000002"
        }
      });
      await reject(f);
      old.reject({ ...timeout("human_device_expired"), kind: "auth" });
      await setImmediate();
      expect(f.snapshot()).toMatchObject({
        syncPhase: "stale_conflict",
        lastError: conflict,
        loadingKinds: []
      });
    } finally {
      f.controller.dispose();
    }
  });

  it.each([
    "edit",
    "tombstone"
  ] as const)("only resolves a rejected comment %s when that comment is covered", async (kind) => {
    const f = await fixture();
    try {
      const comment = exampleCommentProjection;
      const other = { ...comment, commentId: commentIdSchema.parse("comment-002") };
      const changed = { ...comment, revision: 3 };
      const rejectComment = async () => {
        const input = { commentId: comment.commentId, expectedRevision: 1 };
        if (kind === "edit") {
          vi.mocked(f.api.editCollaborationComment).mockRejectedValueOnce(conflict);
          await expect(f.controller.editComment({ ...input, body: "updated" })).resolves.toBeNull();
        } else {
          vi.mocked(f.api.tombstoneCollaborationComment).mockRejectedValueOnce(conflict);
          await expect(f.controller.tombstoneComment(input)).resolves.toBeNull();
        }
      };
      const checkConflict = () =>
        expect(f.snapshot()).toMatchObject({ syncPhase: "stale_conflict", lastError: conflict });
      await f.controller.trackWorkItemComments(comment.workItem);
      await rejectComment();
      if (kind === "edit") {
        vi.mocked(f.api.editCollaborationComment).mockResolvedValueOnce(other);
        await f.controller.editComment({
          commentId: other.commentId,
          expectedRevision: 1,
          body: "other"
        });
      } else {
        vi.mocked(f.api.tombstoneCollaborationComment).mockResolvedValueOnce({
          ...other,
          tombstoned: true
        });
        await f.controller.tombstoneComment({ commentId: other.commentId, expectedRevision: 1 });
      }
      checkConflict();
      await f.controller.refreshAuthoritative({
        reason: "deferred",
        deferTrackedCommentKey: workItemKey(comment.workItem)
      });
      checkConflict();
      f.listComments.mockResolvedValueOnce({ items: [other], nextCursor: null });
      await f.controller.refreshAuthoritative();
      checkConflict();
      const gate = deferred<typeof exampleActivityListPage>();
      f.listActivity.mockReturnValueOnce(gate.promise);
      f.listComments.mockResolvedValueOnce({ items: [changed], nextCursor: null });
      const older = f.controller.refreshAuthoritative();
      await setImmediate();
      await rejectComment();
      gate.resolve(exampleActivityListPage);
      await older;
      checkConflict();
      f.listComments.mockResolvedValueOnce({ items: [changed], nextCursor: null });
      await expect(f.controller.refreshAuthoritative()).resolves.toEqual({ status: "applied" });
      expect(f.snapshot()).toMatchObject({ syncPhase: "ready", lastError: null });
      expect(
        Object.values(f.snapshot().mutationsById).filter((m) => m.status === "rejected")
      ).toHaveLength(2);
    } finally {
      f.controller.dispose();
    }
  });
});
