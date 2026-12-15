import { expect, vi } from "vitest";
import type { WorkspaceCanvasCommandsResult } from "../../renderer/hooks/useWorkspaceCanvasCommands";
import type { AppFlowNode } from "../../renderer/types";

export function sharedPressCommands() {
  const stageLayout = vi.fn<WorkspaceCanvasCommandsResult["stageLayout"]>(() => ({
    discard: vi.fn(),
    submit: async () => ({ status: "retired", ok: false, error: null, staleConflict: null })
  }));
  const commands: WorkspaceCanvasCommandsResult = {
    enabled: true,
    sessionAuthority: {},
    layout: null,
    stageLayout,
    projection: null,
    projectionStatus: null,
    initialRuntimeAvailability: null,
    offline: false,
    submit: vi.fn(),
    reconnect: vi.fn(),
    snapshot: {
      session: null,
      connectionPhase: "connected",
      lastError: null,
      lastStaleConflict: null,
      busy: false
    }
  };
  return { commands, stageLayout };
}

export const pendingPressCases = [
  ...["local", "shared"].flatMap((scope) =>
    ["mouse", "touch"].flatMap((first) => [
      ...["threshold", "active", "release", "tiny", "joined", "still", "handoff"].map(
        (phase) => `press-second-${scope}-${first}-${phase}`
      ),
      ...["threshold", "release", "continue", "member"].map(
        (phase) => `press-active-${scope}-${first}-${phase}`
      )
    ])
  ),
  ...["mouse", "touch"].flatMap((first) =>
    ["pending", "moving"].map((phase) => `press-active-local-${first}-ack-${phase}`)
  ),
  "press-overlap",
  "press-early",
  "press-shift",
  "press-back",
  "press-layout-only",
  "press-filter",
  "press-restore",
  "press-peer",
  "press-group",
  "press-stable"
];

export async function exercisePendingPress(
  order: string,
  target: Element,
  mouse: (target: Element | Window, type: string, x: number) => void,
  touch: (type: string, x: number) => void,
  render: (updated: boolean, hidden?: boolean) => void,
  advanceFrames: () => Promise<void>,
  settle: () => Promise<void>,
  current: () => AppFlowNode[],
  count: () => number,
  panCount: () => number,
  fresh: () => Element
) {
  if (order.startsWith("press-second-") || order.startsWith("press-active-")) {
    const pointer = (type: string, x: number) =>
      mouse(type === "down" ? target : window, `mouse${type}`, x);
    const finger = (type: string, x: number) =>
      touch(type === "down" ? "touchstart" : type === "up" ? "touchend" : "touchmove", x);
    const [first, second] = order.includes("-mouse-") ? [pointer, finger] : [finger, pointer];
    first("down", 125);
    first("move", 135);
    const moved = !order.endsWith("-threshold");
    if (moved) first("move", 165);
    if (order.includes("-ack-")) {
      first("up", 165);
      first("down", 155);
      const advance = () => {
        first("move", 165);
        first("move", 195);
      };
      if (order.endsWith("-moving")) advance();
      await advanceFrames();
      expect(count()).toBe(1);
      render(true);
      if (order.endsWith("-pending")) advance();
      first("move", 225);
      await advanceFrames();
      expect(current()[0].position.x).toBe(91);
      first("up", 225);
      await settle();
      expect(count()).toBe(2);
      return;
    }
    if (order.startsWith("press-active-")) {
      render(true);
      await settle();
      const expected = order.endsWith("-member") ? [1, 520] : [335, 415];
      expect(current().map((node) => node.position.x)).toEqual(expected);
      if (order.endsWith("-continue")) {
        first("move", 794);
        first("move", 795);
        await settle();
        expect(panCount()).toBe(0);
      }
      first("up", moved ? 165 : 135);
      await settle();
      expect(current().map((node) => node.position.x)).toEqual(expected);
      expect(current().some((node) => node.dragging)).toBe(false);
      expect(count()).toBe(0);
      first("down", 350);
      first("move", 360);
      first("move", 400);
      first("up", 400);
      await settle();
      expect(count()).toBe(1);
      expect(current()[0].position.x).toBe(expected[0] + 40);
      return;
    }
    second("down", 125);
    if (order.endsWith("-tiny")) second("move", 126);
    if (["joined", "still", "handoff"].some((phase) => order.endsWith(phase))) {
      second("move", 135);
      second("move", 185);
    }
    first("up", moved ? 165 : 135);
    await settle();
    if (order.endsWith("-handoff")) {
      const preview = current()[0].position.x;
      second("up", 185);
      await settle();
      expect(count()).toBe(1);
      expect(current()[0].position.x).toBe(preview);
      expect(current()[0].dragging).toBeFalsy();
      return;
    }
    const committed = count();
    render(true);
    const release = order.endsWith("-release") || order.endsWith("-still");
    if (!release) {
      second("move", 135);
      second("move", 794);
      second("move", 795);
      expect(current()[0].position.x).toBe(335);
      expect(current()[0].dragging).toBeFalsy();
      expect(panCount()).toBe(0);
    }
    second("up", release ? 125 : 795);
    await settle();
    expect(count()).toBe(committed);
    expect(current()[0].position.x).toBe(335);
    vi.runOnlyPendingTimers();
    second("down", 350);
    second("move", 360);
    second("move", 400);
    second("up", 400);
    await settle();
    expect(count()).toBe(committed + 1);
    expect(current()[0].position.x).toBe(375);
    return;
  }
  if (order === "press-overlap" || order === "press-early") {
    const staleTouch = order === "press-overlap";
    if (staleTouch) touch("touchstart", 125);
    else mouse(target, "mousedown", 125);
    render(true);
    if (staleTouch) {
      mouse(target, "mousedown", 370);
      mouse(window, "mousemove", 380);
      mouse(window, "mousemove", 415);
      touch("touchmove", 135);
      touch("touchmove", 185);
      touch("touchend", 185);
    } else {
      touch("touchstart", 370);
      mouse(window, "mousemove", 135);
      mouse(window, "mousemove", 185);
      touch("touchmove", 380);
      touch("touchmove", 415);
      mouse(window, "mouseup", 185);
    }
    expect(count()).toBe(0);
    if (staleTouch) mouse(window, "mouseup", 415);
    else touch("touchend", 415);
    await settle();
    expect(count()).toBe(1);
    expect(current()[0].position.x).toBe(-15);
    return;
  }
  const valid = order === "press-peer" || order === "press-stable";
  const drag = () => {
    mouse(window, "mousemove", 135);
    mouse(window, "mousemove", valid ? 175 : 794);
  };
  mouse(target, "mousedown", 125);
  if (order === "press-filter" || order === "press-restore") {
    render(false, true);
    if (order === "press-restore") render(false);
  } else {
    render(true);
    if (order === "press-back") render(false);
  }
  const before = current().map((node) => node.position);
  drag();
  if (!valid) {
    await settle();
    expect(panCount()).toBe(0);
    expect(current().some((node) => node.dragging)).toBe(false);
  }
  mouse(window, "mouseup", valid ? 175 : 794);
  await settle();
  expect(count()).toBe(valid ? 1 : 0);
  if (valid) {
    expect(current().map((node) => node.position.x)).toEqual([
      41,
      order === "press-stable" ? 415 : 520
    ]);
    return;
  }
  expect(current().map((node) => node.position)).toEqual(before);
  render(false);
  mouse(fresh(), "mousedown", 125);
  mouse(window, "mousemove", 135);
  mouse(window, "mousemove", 175);
  mouse(window, "mouseup", 175);
  await settle();
  expect(count()).toBe(1);
  expect(current()[0].position.x).toBe(41);
}
