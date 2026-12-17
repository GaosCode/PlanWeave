import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import {
  activityRecordSchema,
  type ActivityListPage
} from "@planweave-ai/collaboration-protocol/activity/comments";
import { humanObserverEventSchema } from "@planweave-ai/collaboration-protocol/activity/observer";
import {
  exampleAssignmentProjection,
  exampleMemberPage,
  exampleObserverEvent
} from "@planweave-ai/collaboration-protocol/fixtures/collaboration";
import { CollaborationReadModelController } from "../renderer/collaboration/CollaborationReadModelController";
import { buildCollaborationNotificationDrafts } from "../renderer/collaboration/assigneeSurfaceViewModels";
import { scopedProjectFixture } from "./helpers/collaborationOperationScopeFixture";
import { createMockApi, idleStatus } from "./helpers/collaborationReadModelFixtures";

const project = scopedProjectFixture({
  profileId: "profile-demo-001",
  projectId: "project-demo-001"
});
const timeout = { kind: "timeout", code: "activity_timeout", message: "Timeout", retryable: true };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function joined(id: string) {
  return activityRecordSchema.parse({
    projectId: project.projectId,
    activityId: id,
    type: "member_joined",
    source: { kind: "membership", sourceId: id },
    summary: { headline: id, humanPrincipalId: id },
    subjects: [{ kind: "human", humanPrincipalId: id }],
    occurredAt: exampleObserverEvent.occurredAt
  });
}

function run(dispatchId: string, type: "remote_run_started" | "remote_run_succeeded") {
  return activityRecordSchema.parse({
    projectId: project.projectId,
    activityId: `${dispatchId}-${type}`,
    type,
    source: { kind: "remote_run", sourceId: dispatchId },
    summary: { headline: type, dispatchId },
    subjects: [],
    workItem: exampleObserverEvent.workItem,
    occurredAt: exampleObserverEvent.occurredAt
  });
}

const initial = { items: [joined("initial")], nextCursor: null };
const older = {
  items: [joined("one"), run("job", "remote_run_started"), run("obsolete", "remote_run_started")],
  nextCursor: null
};
const newer = {
  items: [joined("two"), joined("one"), run("job", "remote_run_succeeded")],
  nextCursor: null
};

async function fixture() {
  const mock = createMockApi({ activity: initial });
  const controller = new CollaborationReadModelController({ api: mock.api });
  await controller.setActiveProject(project);
  mock.listActivity.mockClear();
  const snapshot = () => controller.getSnapshot();
  function drafts() {
    const state = snapshot();
    return buildCollaborationNotificationDrafts({
      scope: state,
      activity: state.activity,
      mutations: Object.values(state.mutationsById),
      labels: {
        assignmentUpdated: "updated",
        assignmentFailed: "failed",
        membershipChanged: "joined",
        mutationConfirmed: "confirmed",
        mutationRejected: "rejected"
      }
    });
  }
  function event(
    cursor: number,
    kind: "activity" | "remote_run" | "invitation" | "membership" = "activity",
    direct = false
  ) {
    mock.signalListeners[0]!({
      type: "human.observer.event",
      profileId: project.profileId,
      projectId: project.projectId,
      event: humanObserverEventSchema.parse({
        ...exampleObserverEvent,
        kind,
        cursor,
        previousCursor: cursor - 1,
        ...(direct ? { dispatchId: "job", remoteRunStatus: "progress" } : {})
      })
    });
  }
  function hold() {
    const read = deferred<ActivityListPage>();
    mock.listActivity.mockReturnValueOnce(read.promise);
    return read;
  }
  return { ...mock, controller, snapshot, drafts, event, hold };
}

describe("global collaboration activity ordering", () => {
  it.each([
    "success",
    "timeout"
  ] as const)("ignores late %s after a newer page and notification identities were published", async (outcome) => {
    const f = await fixture();
    try {
      const stale = f.hold();
      const latest = f.hold();
      f.event(2, outcome === "success" ? "remote_run" : "activity");
      f.event(4, outcome === "success" ? "activity" : "remote_run");
      latest.resolve(newer);
      await setImmediate();
      const drafts = f.drafts();
      expect(drafts.map(({ detail }) => detail)).toEqual(["two", "one"]);
      expect(f.snapshot()).toMatchObject({ observerCursor: 4, loadingKinds: ["activity"] });
      if (outcome === "success") stale.resolve(older);
      else stale.reject(timeout);
      await setImmediate();
      expect(f.drafts()).toEqual(drafts);
      expect(f.snapshot()).toMatchObject({
        activity: newer.items,
        observerCursor: 4,
        loadingKinds: [],
        syncPhase: "ready",
        lastError: null
      });
      expect(f.snapshot().remoteRunsByDispatchId.job?.status).toBe("succeeded");
      expect(f.snapshot().remoteRunsByDispatchId.obsolete).toBeUndefined();
      f.event(2);
      f.event(4);
      await setImmediate();
      expect(f.listActivity).toHaveBeenCalledTimes(2);
    } finally {
      f.controller.dispose();
    }
  });

  it("keeps a failed successor retryable below the high-water cursor without restoring a stale page", async () => {
    const f = await fixture();
    try {
      const stale = f.hold();
      const latest = f.hold();
      f.event(2);
      f.event(4, "remote_run");
      f.event(5, "remote_run", true);
      latest.reject(timeout);
      await setImmediate();
      stale.resolve(older);
      await setImmediate();
      expect(f.snapshot()).toMatchObject({
        observerCursor: 5,
        activity: initial.items,
        loadingKinds: [],
        syncPhase: "degraded",
        lastError: timeout,
        remoteRunsByDispatchId: { job: { status: "progress", observerCursor: 5 } }
      });
      expect(f.listActivity).toHaveBeenCalledTimes(2);
      f.listActivity.mockResolvedValueOnce(newer);
      f.event(4, "remote_run");
      await setImmediate();
      expect(f.snapshot()).toMatchObject({
        observerCursor: 5,
        activity: newer.items,
        loadingKinds: [],
        syncPhase: "ready",
        lastError: null,
        remoteRunsByDispatchId: { job: { status: "progress", observerCursor: 5 } }
      });
      f.event(2);
      f.event(4);
      await setImmediate();
      expect(f.listActivity).toHaveBeenCalledTimes(3);
    } finally {
      f.controller.dispose();
    }
  });

  it.each([
    "success",
    "timeout"
  ] as const)("rechecks an earlier aggregate %s after other resources settle", async (outcome) => {
    const f = await fixture();
    try {
      const members = deferred<typeof exampleMemberPage>();
      f.listMembers.mockReturnValueOnce(members.promise);
      const original = f.hold();
      const next = f.hold();
      const aggregate = f.controller.refreshAuthoritative();
      await setImmediate();
      if (outcome === "success") original.resolve(older);
      else original.reject(timeout);
      await setImmediate();
      f.event(10);
      members.resolve(exampleMemberPage);
      await expect(aggregate).resolves.toEqual({ status: "incomplete" });
      expect(f.snapshot()).toMatchObject({
        loadingKinds: ["activity"],
        syncPhase: "loading",
        lastError: null
      });
      next.resolve(newer);
      await setImmediate();
      expect(f.snapshot()).toMatchObject({
        observerCursor: 10,
        activity: newer.items,
        loadingKinds: [],
        syncPhase: "ready",
        lastError: null
      });
    } finally {
      f.controller.dispose();
    }
  });

  it("retains a current aggregate error and recovers the failed event with a manual successor", async () => {
    const f = await fixture();
    try {
      const old = f.hold();
      const current = f.hold();
      f.event(6);
      const manual = f.controller.refreshAuthoritative();
      await setImmediate();
      old.resolve(older);
      await setImmediate();
      expect(f.snapshot()).toMatchObject({
        observerCursor: 0,
        activity: initial.items,
        syncPhase: "loading"
      });
      current.reject(timeout);
      await expect(manual).resolves.toEqual({ status: "failed", error: timeout });
      expect(f.snapshot()).toMatchObject({
        syncPhase: "error",
        lastError: timeout,
        loadingKinds: []
      });
      f.listActivity.mockResolvedValueOnce(newer);
      await expect(f.controller.refreshAuthoritative()).resolves.toEqual({ status: "applied" });
      expect(f.snapshot()).toMatchObject({
        observerCursor: 6,
        activity: newer.items,
        syncPhase: "ready",
        lastError: null
      });
      f.event(6);
      await setImmediate();
      expect(f.listActivity).toHaveBeenCalledTimes(3);
    } finally {
      f.controller.dispose();
    }
  });

  it("waits for the latest activity even after a different replacement becomes current", async () => {
    const f = await fixture();
    try {
      const original = f.hold();
      const replacement = f.hold();
      const members = deferred<typeof exampleMemberPage>();
      const nextMembers = deferred<typeof exampleMemberPage>();
      f.listMembers.mockReturnValueOnce(members.promise).mockReturnValueOnce(nextMembers.promise);
      const aggregate = f.controller.refreshAuthoritative();
      await setImmediate();
      f.event(2);
      f.event(3, "membership");
      members.resolve(exampleMemberPage);
      original.reject(timeout);
      await expect(aggregate).resolves.toEqual({ status: "incomplete" });
      replacement.resolve(newer);
      await setImmediate();
      expect(f.snapshot().syncPhase).toBe("loading");
      const last = f.hold();
      f.event(4);
      nextMembers.resolve(exampleMemberPage);
      await setImmediate();
      expect(f.snapshot().syncPhase).toBe("loading");
      last.reject(timeout);
      await setImmediate();
      expect(f.snapshot()).toMatchObject({
        activity: newer.items,
        lastError: timeout,
        loadingKinds: []
      });
      f.listActivity.mockResolvedValueOnce(initial);
      f.event(4);
      await setImmediate();
      expect(f.snapshot()).toMatchObject({
        observerCursor: 4,
        activity: initial.items,
        syncPhase: "ready",
        lastError: null
      });
    } finally {
      f.controller.dispose();
    }
  });

  it.each([
    "members_first",
    "authority_first",
    "failed_authority"
  ] as const)("requires both member and authority coverage during a replacement (%s)", async (order) => {
    const f = await fixture();
    try {
      const authority = await f.controller.ensureWorkAuthority(
        exampleAssignmentProjection.workItem
      );
      if (!authority) throw new Error("Missing work authority");
      const oldAuthority = deferred<typeof authority>();
      const nextAuthority = deferred<typeof authority>();
      vi.mocked(f.api.getCollaborationWorkAuthority)
        .mockReturnValueOnce(oldAuthority.promise)
        .mockReturnValueOnce(nextAuthority.promise);
      const oldMembers = deferred<typeof exampleMemberPage>();
      const nextMembers = deferred<typeof exampleMemberPage>();
      f.listMembers
        .mockReturnValueOnce(oldMembers.promise)
        .mockReturnValueOnce(nextMembers.promise);
      f.event(2, "membership");
      const manual = f.controller.refreshAuthoritative();
      await setImmediate();
      oldAuthority.reject(timeout);
      oldMembers.resolve(exampleMemberPage);
      if (order === "members_first") nextMembers.resolve(exampleMemberPage);
      else if (order === "authority_first") nextAuthority.resolve(authority);
      else nextAuthority.reject(timeout);
      await setImmediate();
      expect(f.snapshot().observerCursor).toBe(0);
      if (order === "members_first") nextAuthority.resolve(authority);
      else nextMembers.resolve(exampleMemberPage);
      if (order === "failed_authority") {
        await expect(manual).resolves.toEqual({ status: "failed", error: timeout });
        expect(f.snapshot()).toMatchObject({ observerCursor: 0, lastError: timeout });
        f.event(2, "membership");
      } else await expect(manual).resolves.toEqual({ status: "applied" });
      await setImmediate();
      expect(f.snapshot()).toMatchObject({
        observerCursor: 2,
        syncPhase: "ready",
        lastError: null,
        loadingKinds: []
      });
    } finally {
      f.controller.dispose();
    }
  });

  it.each([
    "project",
    "clear",
    "dispose"
  ] as const)("retires old activity leases and emissions on %s", async (transition) => {
    const f = await fixture();
    try {
      const old = f.hold();
      f.event(2);
      if (transition === "dispose") f.controller.dispose();
      else if (transition === "clear") f.controller.clear();
      else
        await f.controller.setActiveProject(
          scopedProjectFixture({ profileId: project.profileId, projectId: "second-project" })
        );
      const next = f.hold();
      const activating =
        transition === "dispose" ? undefined : f.controller.setActiveProject(project);
      await setImmediate();
      const before = f.snapshot();
      if (activating) expect(before.loadingKinds).toContain("activity");
      if (transition === "project") old.resolve(older);
      else old.reject(timeout);
      await setImmediate();
      expect(f.snapshot()).toBe(before);
      next.resolve(newer);
      await activating;
      if (activating)
        expect(f.snapshot()).toMatchObject({
          observerCursor: 0,
          activity: newer.items,
          loadingKinds: [],
          lastError: null
        });
    } finally {
      if (transition !== "dispose") f.controller.dispose();
    }
  });

  it("does not overflow the retry window for superseded activity already covered by a successor", async () => {
    const f = await fixture();
    try {
      for (let cursor = 1; cursor < 257; cursor += 2) {
        const old = f.hold();
        const current = f.hold();
        f.event(cursor);
        f.event(cursor + 1);
        current.resolve(newer);
        await setImmediate();
        old.reject(timeout);
        await setImmediate();
      }
      expect(f.listActivity).toHaveBeenCalledTimes(256);
      expect(f.snapshot()).toMatchObject({
        observerCursor: 256,
        activity: newer.items,
        loadingKinds: [],
        syncPhase: "ready",
        lastError: null
      });
    } finally {
      f.controller.dispose();
    }
  });

  it.each([
    "success",
    "timeout"
  ] as const)("preserves an expired session on replacement %s", async (outcome) => {
    const f = await fixture();
    try {
      const old = f.hold();
      const replacement = f.hold();
      const manual = f.controller.refreshAuthoritative();
      await setImmediate();
      f.event(2);
      old.resolve(older);
      await expect(manual).resolves.toEqual({ status: "incomplete" });
      const status = idleStatus();
      f.statusListeners[0]!({
        ...status,
        session: {
          ...status.session,
          phase: "error",
          detail: "observer:auth_expired",
          lastErrorCode: "human_device_expired"
        }
      });
      if (outcome === "success") replacement.resolve(newer);
      else replacement.reject(timeout);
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
});
