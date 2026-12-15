import { act } from "@testing-library/react";
import { it, expect, vi } from "vitest";
import type { DesktopBridgeApi } from "@planweave-ai/runtime";
import { createDesktopBridgeMock } from "../desktopBridgeMock";
import { deferred, layout, project, projectSnapshot } from "../helpers/desktopProjectFixtures";

const positions = (a: number, b = 415) => ({
  ...layout,
  nodes: [
    { nodeId: "T-001", x: a, y: 80 },
    { nodeId: "T-002", x: b, y: 80 }
  ]
});

async function setup(rejectAt?: number) {
  let disk = positions(80);
  const gate = deferred<void>();
  const save = vi.fn<DesktopBridgeApi["saveDesktopLayout"]>(async (_canvas, next, intent) => {
    if (!intent || !("nodeIds" in intent)) throw Error("Missing target ids");
    const changed = new Set(intent.nodeIds);
    const nodes = disk.nodes.map((node) => {
      if (!changed.has(node.nodeId)) return node;
      const previous = intent.base.nodes.find((row) => row.nodeId === node.nodeId);
      if (previous?.x !== node.x || previous.y !== node.y) throw Error("Layout conflict");
      return next.nodes.find((row) => row.nodeId === node.nodeId)!;
    });
    const reject = save.mock.calls.length === rejectAt;
    if (!reject) disk = { ...disk, nodes };
    const saved = disk;
    await gate.promise;
    if (reject) throw Error("Rejected layout");
    return saved;
  });
  const snapshot = () => projectSnapshot({ layout: disk });
  vi.stubGlobal(
    "planweave",
    createDesktopBridgeMock({
      saveDesktopLayout: save,
      getDesktopProjectSnapshot: vi.fn(async () => snapshot())
    })
  );
  vi.resetModules();
  const { localLayoutProjectionHarness } = await import("../helpers/workspaceLayoutIntentsHarness");
  const hook = localLayoutProjectionHarness(disk);
  const current = () => hook.result.current;
  const event = { type: "touchmove", changedTouches: [{ identifier: 7 }] };
  function move(x: number) {
    const { actions, node } = current();
    act(() => {
      actions.handleNodeDragStart(event, node, [node]);
      actions.handleNodesChange([
        { type: "position", id: node.id, position: { x, y: 80 }, dragging: true }
      ]);
      actions.handleNodeDrag(event);
    });
  }
  function release(x: number, type = "touchend") {
    const { actions, node } = current();
    const target = { ...node, position: { x, y: 80 } };
    let result!: Promise<void>;
    act(() => {
      actions.handleNodesChange([
        { type: "position", id: node.id, position: target.position, dragging: false }
      ]);
      result = actions.handleNodeDragStop({ ...event, type }, target, [target]);
    });
    return result;
  }
  function read() {
    const s = current().snapshots;
    const request = s.beginSnapshotRequest(
      { projectRoot: project.rootPath, canvasId: "canvas-a" },
      { includeLayout: true }
    );
    const value = snapshot();
    return async (lateRead = false) => {
      await act(async () => {
        s.applyDesktopProjectSnapshot(
          lateRead ? snapshot() : value,
          request.graph.graphSequence,
          request.writeScope
        );
      });
    };
  }
  const before = read();
  move(110);
  const first = release(110);
  const ack = () =>
    act(async () => {
      gate.resolve();
      await first;
    });
  return {
    current,
    save,
    ack,
    move,
    release,
    before,
    read,
    disk: () => disk,
    write: (a: number, b: number) => {
      disk = positions(a, b);
    }
  };
}

export function layoutPublicationCases() {
  it.each([
    "peer",
    "early release",
    "cancel",
    "target",
    "single",
    "target first",
    "coincident failure",
    "released failure"
  ])("keeps overlapping confirmations for %s", async (scenario) => {
    const h = await setup(scenario.endsWith("failure") ? 1 : undefined);
    const target = scenario.startsWith("target") || scenario === "single";
    if (scenario !== "single") h.move(140);
    if (scenario === "target first") await h.ack();
    h.write(target ? 335 : 110, 535);
    await h.read()();
    if (!target) expect.soft(h.current().node.position.x).toBe(140);
    const second =
      scenario === "early release" || scenario === "released failure" ? h.release(140) : null;
    if (scenario !== "target first") await h.ack();
    if (!second) expect.soft(h.current().layout?.nodes).toEqual(h.disk().nodes);
    if (scenario !== "single")
      await act(async () => {
        await (second ?? h.release(140, scenario === "cancel" ? "touchcancel" : "touchend"));
      });
    const accepted = scenario === "peer" || scenario === "early release";
    expect(h.save.mock.calls.map(([, value]) => value.nodes[0].x)).toEqual(
      accepted ? [110, 140] : [110]
    );
    expect(h.disk()).toEqual(positions(target ? 335 : accepted ? 140 : 110, 535));
    expect(h.current().layout?.nodes).toEqual(h.disk().nodes);
    expect(h.current().node.position.x).toBe(h.disk().nodes[0].x);
  });
  it.each([
    true,
    false
  ])("retains a committed predecessor when a queued write fails, refreshed %s", async (refreshed) => {
    const h = await setup(2);
    h.move(140);
    const second = h.release(140);
    if (refreshed) await h.read()();
    await h.ack();
    await act(async () => {
      await second;
    });
    expect(h.disk()).toEqual(positions(110));
    expect(h.current().node.position.x).toBe(110);
    expect(h.current().layout?.nodes).toEqual(h.disk().nodes);
    expect(h.save.mock.calls.map(([, , intent]) => intent?.base.nodes[0].x)).toEqual([80, 110]);
  });

  it("retains three consecutive edits when the disk confirms the first before its response", async () => {
    const h = await setup();
    h.move(140);
    const second = h.release(140);
    h.move(170);
    h.write(110, 535);
    await h.read()();
    expect(h.current().node.position.x).toBe(170);
    await h.ack();
    await act(async () => {
      await second;
    });
    expect(h.current().node.position.x).toBe(170);
    await act(async () => {
      await h.release(170);
    });
    expect(h.save.mock.calls.map(([, , intent]) => intent?.base.nodes[0].x)).toEqual([
      80, 110, 140
    ]);
    expect(h.current().layout?.nodes).toEqual(positions(170, 535).nodes);
    expect(h.disk()).toEqual(positions(170, 535));
  });

  it("revokes pending presses on a rejected coincident write", async () => {
    const h = await setup(1);
    const press = h.current().actions.handleNodeDragStart.capturePress(["T-001"]);
    h.write(110, 535);
    await h.read()();
    expect(press.isCurrent()).toBe(true);
    await h.ack();
    expect(press.isCurrent()).toBe(false);
    press.release();
    expect(h.current().layout?.nodes).toEqual(positions(110, 535).nodes);
    expect(h.save).toHaveBeenCalledTimes(1);
  });

  it("does not revive queued positions after an intervening target returns to its old value", async () => {
    const h = await setup();
    h.move(140);
    const queued = h.release(140);
    h.write(335, 535);
    await h.read()();
    h.write(110, 535);
    await h.read()();
    await h.ack();
    await act(async () => {
      await queued;
    });
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.disk()).toEqual(positions(110, 535));
    expect(h.current().node.position.x).toBe(110);
    h.move(175);
    await act(async () => {
      await h.release(175);
    });
    expect(h.disk()).toEqual(positions(175, 535));
  });

  it.each([true, false])("rechecks a read crossing the commit, late disk read %s", async (late) => {
    const h = await setup();
    await h.ack();
    if (late) h.write(335, 535);
    await h.before(late);
    expect(h.current().layout?.nodes).toEqual(h.disk().nodes);
  });
}
