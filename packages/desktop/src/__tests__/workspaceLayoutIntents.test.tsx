// @vitest-environment jsdom

import { act } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { selection, workspaceLayoutHarness } from "./helpers/workspaceLayoutIntentsHarness";

describe("Workspace layout intent ownership", () => {
  it.each([
    "mouse",
    "touch"
  ])("retires an active %s drag on a newer target revision", async (input) => {
    const h = await workspaceLayoutHarness();
    const seed = h.drag(3, 510);
    const saved = await h.finish(0);
    await seed;
    const event = { type: `${input}move`, changedTouches: [{ identifier: 0 }] };
    const node = h.result.current.nodes[0];
    const moved = { ...node, position: { x: 110, y: 80 } };
    act(() => {
      const actions = h.result.current.actions;
      actions.handleNodeDragStart(event, node, [node]);
      actions.handleNodesChange([
        { id: node.id, type: "position", position: moved.position, dragging: true }
      ]);
      actions.handleNodeDrag(event);
    });
    expect(h.position(1)).toBe(110);
    const remote = structuredClone(saved);
    remote.replica.revision++;
    remote.replica.contentDigest = "d".repeat(64);
    remote.replica.content.layout.nodes[0].x = 335;
    h.signal(remote);
    expect(h.position(1)).toBe(335);
    act(() => {
      const actions = h.result.current.actions;
      actions.handleNodesChange([
        { id: node.id, type: "position", position: moved.position, dragging: false }
      ]);
      void actions.handleNodeDragStop(
        { ...event, type: input === "mouse" ? "mouseup" : "touchend" },
        moved,
        [moved]
      );
    });
    expect(h.pending).toHaveLength(1);
    expect(h.position(1)).toBe(335);
    expect(h.result.current.nodes[0].dragging).toBeFalsy();
    h.unmount();
  });

  it.each([
    "single",
    "group",
    "reorder"
  ])("checks the original Workspace press across a peer refresh, %s", async (mode) => {
    const h = await workspaceLayoutHarness();
    const seed = h.drag(3, 510);
    const saved = await h.finish(0);
    await seed;
    const ids = mode === "single" ? ["T-001"] : ["T-001", "T-002"];
    const check = h.result.current.actions.handleNodeDragStart.capturePress(ids);
    const remote = structuredClone(saved);
    remote.replica.revision++;
    remote.replica.contentDigest = "e".repeat(64);
    if (mode === "reorder") remote.replica.content.layout.nodes.reverse();
    else remote.replica.content.layout.nodes[1].x = 988;
    h.signal(remote);
    expect(check.isCurrent()).toBe(mode !== "group");
    check.release();
    const next = h.result.current.actions.handleNodeDragStart.capturePress(ids);
    h.rerender({ ...selection, canvasId: "canvas-b" });
    await h.ready();
    expect(next.isCurrent()).toBe(false);
    next.release();
    expect(h.pending).toHaveLength(1);
    h.unmount();
  });

  it("retains only current, unchanged drag previews across a projection refresh", async () => {
    const h = await workspaceLayoutHarness();
    const seed = h.drag(3, 510);
    const saved = await h.finish(0);
    await seed;
    const touch = { type: "touchmove", changedTouches: [{ identifier: 0 }] };
    act(() => {
      const actions = h.result.current.actions;
      actions.handleNodeDragStart(touch);
      actions.handleNodesChange(
        ["T-001", "T-002"].map((id, i) => ({
          type: "position",
          id,
          position: { x: 210, y: 80 + i * 360 },
          dragging: true
        }))
      );
      actions.handleNodeDrag(touch);
    });
    const remote = structuredClone(saved);
    remote.replica.revision += 1;
    remote.replica.contentDigest = "e".repeat(64);
    remote.replica.content.layout.nodes[1].x = 988;
    h.signal(remote);
    expect(h.position(1)).toBe(210);
    expect(h.position(2)).toBe(988);
    expect(h.result.current.nodes[0].dragging).toBe(true);
    expect(h.result.current.nodes[1].dragging).toBeFalsy();
    h.rerender({ ...selection, canvasId: "canvas-b" });
    await h.ready();
    expect(h.position(1)).toBe(80);
    expect(h.result.current.nodes[0].dragging).toBeFalsy();
    expect(h.pending).toHaveLength(1);
    h.unmount();
  });

  it.each([
    false,
    true
  ])("withdraws a multi-touch preview before a late stop across a session switch=%s", async (switched) => {
    const h = await workspaceLayoutHarness();
    const seed = h.drag(3, 510);
    const saved = await h.finish(0);
    await seed;
    const event = { type: "touchmove", changedTouches: [{ identifier: 0 }] };
    const id = "T-001";
    const position = { x: 215, y: 80 };
    act(() => {
      const actions = h.result.current.actions;
      actions.handleNodeDragStart(event);
      actions.handleNodesChange([{ id, type: "position", position, dragging: true }]);
      actions.handleNodeDrag(event);
    });
    expect(h.position(1)).toBe(215);
    const remote = structuredClone(saved);
    remote.replica.revision++;
    remote.replica.contentDigest = "d".repeat(64);
    remote.replica.content.layout.nodes[0].x = 814;
    h.signal(remote);
    const second = { identifier: 1 };
    act(() => {
      window.dispatchEvent(
        Object.assign(new Event("touchstart"), {
          touches: [...event.changedTouches, second],
          changedTouches: [second]
        })
      );
    });
    expect(h.position(1)).toBe(814);
    if (switched) {
      h.rerender({ ...selection, canvasId: "canvas-b" });
      await h.ready();
    }
    const node = { id, position, data: {} };
    if (!switched) {
      act(() => {
        window.dispatchEvent(new MouseEvent("mousedown"));
        void h.result.current.actions.handleNodeDragStop({ type: "mouseup" }, node, [node]);
      });
      expect(h.pending).toHaveLength(1);
      expect(h.position(1)).toBe(814);
    }
    act(() => {
      void h.result.current.actions.handleNodeDragStop({ ...event, type: "touchend" }, node, [
        node
      ]);
    });
    expect(h.pending).toHaveLength(1);
    expect(h.position(1)).toBe(switched ? 80 : 814);
    h.unmount();
  });

  it.each([
    ["touchend", "mousemove"],
    ["touchcancel", "mousemove"],
    ["touchend", "touchmove"],
    ["touchend", "touchmove", true],
    ["touchcancel", "touchmove"]
  ])("settles only accepted touch coordinates on %s after %s", async (end, first, threshold = false) => {
    const h = await workspaceLayoutHarness();
    const id = "T-001";
    const event = (type: string) => ({ type, changedTouches: [{ identifier: 0 }] });
    const move = (type: string, x: number) =>
      act(() => {
        h.result.current.actions.handleNodesChange([
          { type: "position", id, position: { x, y: 80 }, dragging: true }
        ]);
        h.result.current.actions.handleNodeDrag(event(type));
      });
    act(() => h.result.current.actions.handleNodeDragStart(event(first)));
    if (first === "mousemove") {
      move("mousemove", 175);
      move("touchmove", 475);
      move("touchmove", 510);
    } else {
      if (!threshold) move("touchmove", 210);
      move("mousemove", 510);
    }
    expect(h.position(1)).toBe(threshold ? 80 : 210);
    const raw = { id, position: { x: 510, y: 80 }, data: {} };
    let done!: Promise<void>;
    act(() => {
      done = h.result.current.actions.handleNodeDragStop(event(end), raw, [raw]);
    });
    if (end === "touchend" && !threshold) {
      expect(h.payload(0, 1)).toBe(210);
      await h.finish(0);
    } else expect(h.pending).toHaveLength(0);
    await done;
    expect(h.position(1)).toBe(end === "touchend" && !threshold ? 210 : 80);
    h.unmount();
  });

  it.each([
    "old-first",
    "fresh-first"
  ])("keeps distinct touch identifiers across session changes, %s", async (order) => {
    const h = await workspaceLayoutHarness();
    const start = (identifier: number) =>
      act(() =>
        h.result.current.actions.handleNodeDragStart({
          type: "touchmove",
          changedTouches: [{ identifier }]
        })
      );
    const stop = (identifier: number, x: number) => {
      const node = { id: "T-001", position: { x, y: 80 }, data: {} };
      const event = { type: "touchend", changedTouches: [{ identifier }] };
      let result!: Promise<void>;
      act(() => {
        result = h.result.current.actions.handleNodeDragStop(event, node, [node]);
      });
      return result;
    };
    start(0);
    h.rerender({ ...selection, authority: "authority-b" });
    await h.ready();
    start(2);
    if (order === "old-first") {
      const stale = stop(0, 158);
      expect(h.pending).toHaveLength(0);
      await stale;
      expect(h.position(1)).toBe(80);
    }
    const current = stop(2, 625);
    expect(h.pending).toHaveLength(1);
    expect(h.payload(0, 1)).toBe(625);
    await h.finish(0);
    await current;
    if (order === "fresh-first") {
      const stale = stop(0, 158);
      expect(h.pending).toHaveLength(1);
      await stale;
    }
    expect(h.position(1)).toBe(625);
    h.unmount();
  });

  it.each([
    "canvas",
    "authority"
  ])("drops a gesture retired by a %s change before staging", async (change) => {
    const h = await workspaceLayoutHarness();
    act(() => h.result.current.actions.handleNodeDragStart());
    h.rerender(
      change === "canvas"
        ? { ...selection, canvasId: "canvas-b" }
        : { ...selection, authority: "authority-b" }
    );
    await h.ready();
    const revision = h.result.current.commands.projection?.revision;
    const retired = h.drag(1, 158);
    expect(h.pending).toHaveLength(0);
    await retired;
    expect(h.position(1)).toBe(80);
    expect(h.result.current.commands.projection?.revision).toBe(revision);
    act(() => h.result.current.actions.handleNodeDragStart());
    const next = h.drag(1, 640);
    await h.finish(0);
    await next;
    expect(h.position(1)).toBe(640);
    h.unmount();
  });

  it("persists every dragged node when the current graph no longer marks them selected", async () => {
    const h = await workspaceLayoutHarness();
    const save = h.drag(1, 600, [{ task: 2, x: 600 }]);
    expect(h.pending).toHaveLength(1);
    expect(h.payload(0, 1)).toBe(600);
    expect(h.payload(0, 2)).toBe(600);
    expect(h.payload(0, 3)).toBe(80);
    await h.finish(0);
    await save;
    expect(h.position(1)).toBe(600);
    expect(h.position(2)).toBe(600);
    expect(h.position(3)).toBe(80);
    h.unmount();
  });

  it("resets a Workspace graph without a local project through real layout submission and confirmation", async () => {
    const h = await workspaceLayoutHarness();
    h.drag(1, 600);
    await h.finish(0);
    let reset!: Promise<void>;
    act(() => {
      reset = h.result.current.actions.resetLayout();
    });
    expect(h.pending[1].input.intent.kind).toBe("update_layout");
    expect(h.payload(1, 1)).toBe(80);
    expect(h.payload(1, 2)).toBe(80);
    expect(h.payload(1, 3)).toBe(80);
    const last = await h.finish(1);
    await reset;
    expect(h.position(1)).toBe(80);
    expect(h.result.current.commands.layout).toEqual(last.replica.content.layout);
    h.unmount();
  });

  it("keeps the second drag visible across the first signal and out of a third stale full-layout capture", async () => {
    const h = await workspaceLayoutHarness();
    h.drag(1, 100);
    h.drag(2, 900);
    const first = h.accepted(0);
    h.signal(first);
    expect(h.result.current.commands.projection?.revision).toBe(2);
    expect(h.result.current.commands.projection?.content.layout.nodes[1].x).toBe(80);
    expect(h.position(2)).toBe(900);
    h.drag(3, 1200);
    await h.finish(0, first);
    expect(h.payload(1, 2)).toBe(900);
    expect(h.payload(1, 3)).toBe(80);
    await h.finish(1);
    expect(h.payload(2, 1)).toBe(100);
    expect(h.payload(2, 2)).toBe(900);
    expect(h.payload(2, 3)).toBe(1200);
    const last = await h.finish(2);
    expect(h.position(2)).toBe(900);
    expect(h.result.current.commands.layout).toEqual(last.replica.content.layout);
    expect(h.result.current.commands.projection).toEqual(last.replica);
    const remote = structuredClone(last);
    remote.replica.revision += 1;
    remote.replica.contentDigest = "f".repeat(64);
    remote.replica.content.layout.nodes[1].x = 990;
    h.signal(remote);
    expect(h.position(2)).toBe(990);
    h.unmount();
  });

  it("preserves an unrelated newer client update while an older accepted return arrives", async () => {
    const h = await workspaceLayoutHarness();
    h.drag(1, 100);
    h.drag(2, 900);
    const first = h.accepted(0);
    h.signal(first);
    const other = structuredClone(first);
    other.replica.revision = 3;
    other.replica.contentDigest = "3".repeat(64);
    other.replica.content.layout.nodes[2].x = 700;
    h.signal(other);
    expect(h.position(2)).toBe(900);
    expect(h.position(3)).toBe(700);
    await act(async () => {
      h.pending[0].done.resolve(first);
    });
    expect(h.payload(1, 3)).toBe(700);
    expect(h.result.current.commands.projection?.revision).toBe(3);
    const last = await h.finish(1);
    expect(h.result.current.commands.layout).toEqual(last.replica.content.layout);
    expect(h.position(3)).toBe(700);
    h.unmount();
  });

  it.each([
    "rejected",
    "throw"
  ] as const)("replays the next drag after %s and does not publish the old operation error", async (failure) => {
    const h = await workspaceLayoutHarness();
    h.drag(1, 100);
    h.drag(2, 900);
    if (failure === "rejected") {
      const rejected = structuredClone(h.accepted(0));
      rejected.status = "rejected";
      rejected.rejectCode = "permission_denied";
      rejected.replica.revision = 1;
      rejected.replica.contentDigest = "1".padStart(64, "0");
      rejected.replica.content.layout.nodes[0].x = 80;
      h.signal(rejected);
      expect(h.result.current.commands.snapshot.lastError).toBeNull();
      await h.finish(0, rejected);
    } else {
      await act(async () => {
        h.pending[0].done.reject(Error("old failure"));
      });
    }
    expect(h.position(1)).toBe(80);
    expect(h.position(2)).toBe(900);
    expect(h.payload(1, 1)).toBe(80);
    expect(h.setError).not.toHaveBeenCalled();
    await h.finish(1);
    h.drag(3, 1200);
    await act(async () => {
      h.pending[2].done.reject(Error("current failure"));
    });
    expect(h.position(3)).toBe(80);
    expect(h.setError).toHaveBeenLastCalledWith("current failure");
    h.drag(3, 1300);
    const last = await h.finish(3);
    expect(h.position(3)).toBe(1300);
    expect(h.result.current.commands.layout).toEqual(last.replica.content.layout);
    expect(h.setError).toHaveBeenLastCalledWith(null);
    h.unmount();
  });

  it.each([
    "canvas",
    "authority",
    "disconnect"
  ] as const)("retires queued intent across %s changes and recovers from late completion", async (change) => {
    const h = await workspaceLayoutHarness();
    h.drag(1, 100);
    h.drag(2, 900);
    const old = h.accepted(0);
    if (change === "canvas") h.rerender({ ...selection, canvasId: "canvas-b" });
    if (change === "authority") h.rerender({ ...selection, authority: "authority-b" });
    if (change === "disconnect") h.rerender({ ...selection, connected: false });
    await h.ready();
    expect(h.position(2)).toBe(80);
    await act(async () => {
      h.pending[0].done.reject(Error("retired failure"));
    });
    expect(h.pending).toHaveLength(1);
    expect(h.setError).not.toHaveBeenCalled();
    h.rerender(selection);
    await h.ready();
    expect(h.position(2)).toBe(80);
    h.signal(old);
    expect(h.position(1)).toBe(100);
    expect(h.position(2)).toBe(80);
    h.drag(2, 950);
    const last = await h.finish(1);
    expect(h.payload(1, 1)).toBe(100);
    expect(h.position(2)).toBe(950);
    expect(h.result.current.commands.layout).toEqual(last.replica.content.layout);
    h.unmount();
  });
});
