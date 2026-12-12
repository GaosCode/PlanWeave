import { act, fireEvent, screen } from "@testing-library/react";
import type { DesktopBridgeApi, DesktopProjectSummary } from "@planweave-ai/runtime";
import { expect, it, vi } from "vitest";
import { deferred, project, projectSnapshot, successfulFileSync } from "./desktopProjectFixtures";
import { graph } from "./graphFixtures";
import { harness, save, textbox } from "./settingsPromptHarness";

const seed = 0x5eed;
const stages = ["list", "active", "snapshot", "register", "body", "policy"] as const;
const transitions = ["copy", "B", "Home2", "unmount"] as const;
const stagesBySeed = stages.map((_, i) => stages[(i + seed) % stages.length]);
const traces = stagesBySeed.flatMap((stage, index) =>
  transitions.flatMap((next, j) =>
    [true, false].map((reject) => ({
      stage,
      next,
      reject,
      notifyFirst: (index + j * 2 + Number(reject)) % 3 === 0
    }))
  )
);
type Trace = (typeof traces)[number];
type Watch = Parameters<DesktopBridgeApi["watchPackageFiles"]>[0];
const main = "canvas-main",
  second = "canvas-second";
function instance(label: string, ino: number, location: string) {
  const summary: DesktopProjectSummary = {
    ...project,
    projectId: location,
    workspaceRoot: `/home/${location}`,
    rootPath: `/src/${location}`,
    sourceRoot: `/src/${location}`,
    workspaceDirectoryIdentity: { dev: 10, ino, birthtimeMs: 1 },
    taskCanvases: [...project.taskCanvases, { ...project.taskCanvases[0], canvasId: second }]
  };
  return { label, summary, body: `${label}:disk`, policy: ino === 1 };
}
function validateSource(label: string, body: string) {
  if (body && !body.startsWith(`${label}:`)) throw new Error(`${label} displayed ${body}`);
}
function toggle() {
  return screen.getByRole("switch", { name: "Inherit global prompt" });
}
async function replay({ stage, next, reject, notifyFirst }: Trace, retry = false) {
  const A = instance("A", 1, "registered");
  const targets = {
    copy: instance("copy", 2, "registered"),
    B: instance("B", 3, "other"),
    Home2: instance("Home2", 4, "home2")
  };
  const owners = [A, ...Object.values(targets)];
  function byInode(ino: number | undefined) {
    const found = owners.find((o) => o.summary.workspaceDirectoryIdentity?.ino === ino);
    if (!found) {
      violations.push(`Unknown physical owner ${ino}`);
      throw new Error(`Unknown physical owner ${ino}`);
    }
    return found;
  }
  const prefix: string[] = [];
  const violations: string[] = [];
  const frames: {
    label: string;
    body: string;
    canvas: string | null;
    title?: string;
    policy: boolean | undefined;
    checked: string | null;
    error: string | null;
    version: number;
    ready: boolean;
  }[] = [];
  const writes: { owner: string; value: string | boolean; stored: boolean }[] = [];
  const watches = new Map<string, Watch>();
  const reads: string[] = [];
  const subscriptions: string[] = [];
  let intent: { owner: string; value: string | boolean; stored: boolean } | undefined;
  let version = 0;
  const h = await harness(undefined, (selection, state, error) => {
    if (!prefix.length) return;
    const label = selection
      ? byInode(selection.workspaceDirectoryIdentity?.ino).label
      : "unselected";
    if (error !== frames.at(-1)?.error) version++;
    frames.push({
      label,
      body: screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Project Prompt" }).value,
      canvas: state.selectedCanvasId,
      title: state.graph?.projectTitle,
      policy: state.projectPromptPolicy?.includeGlobalPrompt,
      checked: toggle().getAttribute("aria-checked"),
      error,
      version,
      ready: state.projectPromptSaveReady
    });
  });
  const { bridge } = h;
  let disk = A;
  const gate = deferred<void>();
  let armed = false,
    hits = 0;
  const { DesktopCommandError } = await import("../../shared/desktopCommandFailure");
  function observedOwner(
    root: string,
    expected: Parameters<DesktopBridgeApi["readProjectPrompt"]>[1]
  ) {
    const owner = byInode(expected.workspaceDirectoryIdentity?.ino);
    const { projectId, kind, rootPath, workspaceRoot, createdAt, workspaceDirectoryIdentity } =
      owner.summary;
    if (
      owner !== disk ||
      root !== rootPath ||
      !expect
        .objectContaining({
          projectId,
          kind,
          rootPath,
          workspaceRoot,
          createdAt,
          workspaceDirectoryIdentity
        })
        .asymmetricMatch(expected)
    )
      violations.push(`Stale request ${JSON.stringify(expected)}`);
    return owner;
  }
  async function pause(kind: Trace["stage"]) {
    reads.push(`${kind}@${disk.label}`);
    if (armed && kind === stage && !hits) {
      hits++;
      await gate.promise;
      if (reject) {
        if (kind === "body" || kind === "policy")
          throw new DesktopCommandError({
            kind: "conflict",
            code: "project_prompt_owner_changed",
            message: "retired write",
            retryable: false
          });
        throw new Error(`rejected ${stage}`);
      }
    }
  }
  vi.mocked(bridge.listProjects).mockImplementation(async () => {
    const result = [disk.summary];
    await pause("list");
    return result;
  });
  vi.mocked(bridge.getProjectOverview).mockImplementation(async () => disk.summary);
  vi.mocked(bridge.getActiveTaskCanvasId).mockImplementation(async (root, expected) => {
    const id = observedOwner(root, expected).summary.activeCanvasId;
    await pause("active");
    return id;
  });
  vi.mocked(bridge.getDesktopProjectSnapshot).mockImplementation(async (ref, expected) => {
    const owner = observedOwner(ref.projectRoot, expected);
    const result = projectSnapshot({
      graph: {
        ...graph,
        projectTitle: `${owner.label}:${ref.canvasId}`,
        projectId: owner.summary.projectId
      },
      projectPromptMarkdown: owner.body,
      projectPromptPolicy: { includeGlobalPrompt: owner.policy }
    });
    await pause("snapshot");
    return result;
  });
  vi.mocked(bridge.readProjectPrompt).mockImplementation(
    async (root, expected) => observedOwner(root, expected).body
  );
  vi.mocked(bridge.refreshPackageFileChanges).mockResolvedValue(successfulFileSync);
  vi.mocked(bridge.watchPackageFiles).mockImplementation(async (ref) => {
    await pause("register");
    subscriptions.push(`start ${ref.registrationId}`);
    watches.set(ref.registrationId, ref);
  });
  vi.mocked(bridge.unwatchPackageFiles).mockImplementation(async (ref) => {
    subscriptions.push(`stop ${ref.registrationId}`);
    watches.delete(ref.registrationId);
  });
  async function submit(owner: typeof disk, value: string | boolean) {
    const kind = typeof value === "string" ? "body" : "policy";
    if (!intent || intent.owner !== owner.label || value !== intent.value) {
      violations.push(`Unscheduled write ${owner.label}: ${value}`);
      throw new Error("Unscheduled write");
    }
    const { stored } = intent;
    intent = undefined;
    writes.push({ owner: owner.label, value, stored });

    if (typeof value === "string") validateSource(owner.label, value);
    if (stored) {
      if (typeof value === "string") owner.body = value;
      else owner.policy = value;
    }
    await pause(kind);
  }
  vi.mocked(bridge.updateProjectPrompt).mockImplementation(async (root, text, expected) => {
    await submit(observedOwner(root, expected), text);
    return text;
  });
  vi.mocked(bridge.readProjectPromptPolicy).mockImplementation(async (root, expected) => ({
    includeGlobalPrompt: observedOwner(root, expected).policy
  }));
  vi.mocked(bridge.updateProjectPromptPolicy).mockImplementation(async (root, patch, expected) => {
    const value = patch.includeGlobalPrompt;
    if (value === undefined) throw new Error("Missing policy");
    await submit(observedOwner(root, expected), value);
    return { includeGlobalPrompt: value };
  });
  let cursor = 0;
  async function step(event: string, run: () => void | Promise<void>) {
    prefix.push(event);
    expect(prefix.length).toBeLessThanOrEqual(15);
    await act(async () => {
      await run();
    });
    expect(violations).toEqual([]);
    expect(intent).toBeUndefined();
    for (const frame of frames.slice(cursor)) {
      validateSource(frame.label, frame.body);
      if (frame.title !== undefined) expect(frame.title).toBe(`${frame.label}:${frame.canvas}`);
      if (frame.policy !== undefined) {
        expect(frame.checked).toBe(String(frame.policy));
        expect(frame.policy).toBe(frame.label === "A");
      }
      if (frame.ready) expect(frame.body).not.toBe("");
    }
    cursor = frames.length;
  }
  function settled() {
    expect(frames.at(-1)).toMatchObject({
      label: disk.label,
      body: disk.body,
      policy: disk.policy,
      canvas: disk.summary.activeCanvasId,
      title: `${disk.label}:${disk.summary.activeCanvasId}`,
      ready: true
    });
    expect([...watches.values()]).toMatchObject([
      {
        projectRoot: disk.summary.rootPath,
        workspaceRoot: disk.summary.workspaceRoot,
        canvasId: disk.summary.activeCanvasId
      }
    ]);
  }
  try {
    await step("open A", () => h.current.loadProject(A.summary));
    settled();
    const [oldWatch] = watches.values();
    const stale = h.current;
    let flight: Promise<unknown> | undefined;
    armed = true;
    if (retry) {
      disk = targets.copy;
      let refresh!: Promise<boolean>;
      await step("replace", () => {
        refresh = h.current.refreshProjects();
      });
      expect(hits).toBe(1);
      for (const event of ["pending", "failed"]) {
        if (event === "failed")
          await step("reject snapshot", async () => {
            gate.resolve();
            await refresh;
          });
        expect(textbox("Project")).toBeDisabled();
        expect(toggle()).toBeDisabled();
        await step(`${event} save`, () => {
          save("Project");
          fireEvent.click(toggle());
        });
        expect(writes).toEqual([]);
      }
      expect(h.error).toContain("rejected snapshot");
      await step("retry", () => h.openLocalProject(disk.summary));
      settled();
      await step("new draft", () => {
        fireEvent.change(textbox("Project"), { target: { value: "copy:retry" } });
      });
      intent = { owner: "copy", value: "copy:retry", stored: true };
      await step("save after retry", () => save("Project"));
      expect(writes).toEqual([{ owner: "copy", value: "copy:retry", stored: true }]);
      settled();
      return;
    }
    if (stage === "body")
      await step("type", () => {
        fireEvent.change(textbox("Project"), { target: { value: "A:draft" } });
      });
    await step(`hold ${stage}`, () => {
      switch (stage) {
        case "list":
          flight = h.current.refreshProjects();
          break;
        case "active":
          flight = h.openLocalProject(A.summary);
          break;
        case "snapshot":
        case "register":
          flight = h.current.loadProject(A.summary, second);
          break;
        case "body":
          intent = { owner: "A", value: "A:draft", stored: !reject };
          save("Project");
          break;
        case "policy":
          intent = { owner: "A", value: false, stored: !reject };
          fireEvent.click(toggle());
          break;
      }
    });
    expect(hits).toBe(1);
    const before = stage === "body" || stage === "policy" ? 1 : 0;
    expect(writes).toEqual(
      before ? [{ owner: "A", value: stage === "body" ? "A:draft" : false, stored: !reject }] : []
    );
    if (next === "unmount") await step("unmount", () => h.view.unmount());
    else {
      disk = targets[next];
      disk.summary.activeCanvasId = reject ? main : second;
      if (next === "Home2") await step("switch Home", () => h.setHome("home-b"));
      await step(`open ${next}`, () => h.openLocalProject(disk.summary));
      settled();
      vi.mocked(bridge.listProjects).mockRejectedValueOnce(new Error("current catalog"));
      await step("new error", async () => {
        await h.current.refreshProjects();
      });
      expect(h.error).toBe("current catalog");
    }
    const checkpoint = () => ({
      state: frames.at(-1),
      registrations: [...watches.keys()],
      writes: writes.length,
      reads: reads.length
    });
    const expected = checkpoint();
    expect(watches.has(oldWatch.registrationId)).toBe(false);
    const events = ["notify", "deliver"];
    if (!notifyFirst) events.reverse();
    for (const event of events) {
      await step(event, async () => {
        if (event === "notify") h.notifyFileChange(oldWatch, "policy/project-prompt.md");
        else {
          gate.resolve();
          await flight;
        }
      });
      expect(checkpoint()).toEqual(expected);
    }
    expect(A.body).toBe(stage === "body" && !reject ? "A:draft" : "A:disk");
    expect(A.policy).toBe(stage !== "policy" || reject);
    if (next === "unmount") {
      expect(watches.size).toBe(0);
      return;
    }
    await step("stale callbacks", async () => {
      await stale.updateProjectPrompt("A:retired");
      await stale.updateProjectPromptPolicy({ includeGlobalPrompt: false });
      save("Project");
    });
    expect(checkpoint()).toEqual(expected);
    const [live] = watches.values();
    disk.body = `${disk.label}:external`;
    await step("current notification", () => h.notifyFileChange(live, "policy/project-prompt.md"));
    expect(h.current.projectPromptSaveReady).toBe(false);
    await step("unconfirmed save", () => save("Project"));
    expect(writes.length).toBe(before);
    await step("confirm file", async () => {
      await h.current.refreshProjectDerivedState({ includePrompt: true });
    });
    settled();
    const value = `${disk.label}:new`;
    await step("edit", () => {
      fireEvent.change(textbox("Project"), { target: { value } });
    });
    intent = { owner: disk.label, value, stored: true };
    await step("save", () => save("Project"));
    expect(writes.slice(before)).toEqual([{ owner: disk.label, value, stored: true }]);
    expect(disk.body).toBe(value);
    settled();
  } catch (error) {
    throw new Error(
      JSON.stringify({
        seed,
        stage,
        next,
        reject,
        notifyFirst,
        prefix,
        writes,
        reads,
        subscriptions,
        last: frames.slice(-2),
        watches: [...watches.values()]
      }),
      { cause: error }
    );
  } finally {
    gate.resolve();
    h.view.unmount();
  }
}
export function testDesktopSessionInterleavings() {
  it.each([
    ["A", "copy:disk"],
    ["copy", "A:disk"]
  ])("bounded workspace negative control %s with %s", (owner, value) => {
    const sequence = [`${owner}:disk`, value, `${owner}:new`];
    const run = (frames: string[]) => {
      for (const body of frames) validateSource(owner, body);
    };
    expect(() => run(sequence.slice(0, 1))).not.toThrow();
    expect(() => run(sequence.slice(0, 2))).toThrow(`${owner} displayed ${value}`);
    expect(() => run([value])).toThrow(`${owner} displayed ${value}`);
  });
  it("bounded workspace locks failed replacement until an explicit retry", () =>
    replay({ stage: "snapshot", next: "copy", reject: true, notifyFirst: false }, true));
  it.each([
    ...traces,
    ...traces
      .filter((t) => t.next === "copy" && !t.reject)
      .map((t) => ({ ...t, notifyFirst: !t.notifyFirst }))
  ])(`bounded workspace seed ${seed} $stage → $next reject=$reject notifyFirst=$notifyFirst`, (trace) =>
    replay(trace));
}
