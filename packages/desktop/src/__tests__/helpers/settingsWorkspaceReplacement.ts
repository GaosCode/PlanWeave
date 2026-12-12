import { act, fireEvent, screen } from "@testing-library/react";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import { expect, it, vi } from "vitest";
import { deferred, project, projectSnapshot } from "./desktopProjectFixtures";
import { harness, save, textbox } from "./settingsPromptHarness";

const original = "Bravo independent prompt.\n";
const backup = "Preserve these backup instructions";
const owner = {
  ...project,
  workspaceRoot: "/home/projects/registered",
  workspaceDirectoryIdentity: { dev: 1, ino: 2, birthtimeMs: 10 }
};
const copy = {
  ...owner,
  workspaceDirectoryIdentity: { ...owner.workspaceDirectoryIdentity, ino: 3 }
};
const other = {
  ...project,
  projectId: "B",
  rootPath: "/tmp/b",
  sourceRoot: "/tmp/b",
  workspaceRoot: "/home/projects/b"
};

function inheritance() {
  return screen.getByRole("switch", { name: "Inherit global prompt" });
}

function frame() {
  const editor = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Project Prompt" });
  const toggle = inheritance();
  return {
    value: editor.value,
    editable: !editor.disabled && !editor.readOnly,
    enabled: !toggle.matches(":disabled"),
    checked: toggle.getAttribute("aria-checked")
  };
}

async function replaceWorkspace(
  initialPolicy: boolean | undefined,
  options: { draft?: string; body?: string; fail?: boolean } = {}
) {
  const frames: ReturnType<typeof frame>[] = [];
  const h = await harness(undefined, (selected) => {
    if (selected?.workspaceDirectoryIdentity?.ino === copy.workspaceDirectoryIdentity.ino)
      frames.push(frame());
  });
  const snapshot = (body: string) =>
    projectSnapshot({
      projectPromptMarkdown: body,
      projectPromptPolicy: { includeGlobalPrompt: initialPolicy ?? true }
    });
  h.promptFiles.set(owner.rootPath, original);
  vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(snapshot(original));
  await act(async () => h.current.loadProject(owner));
  expect(textbox("Project")).toHaveValue(original);
  expect(inheritance()).toHaveAttribute("aria-checked", String(initialPolicy ?? true));
  if (options.draft !== undefined)
    fireEvent.change(textbox("Project"), { target: { value: options.draft } });
  const previous = h.current;
  const list = deferred<DesktopProjectSummary[]>();
  const read = deferred<void>();
  const started = deferred<void>();
  vi.mocked(h.bridge.listProjects).mockReturnValueOnce(list.promise);
  vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValue(copy.activeCanvasId);
  vi.mocked(h.bridge.getDesktopProjectSnapshot).mockImplementationOnce(async () => {
    started.resolve();
    await read.promise;
    if (options.fail) throw new Error("replacement unavailable");
    return snapshot(options.body ?? backup);
  });
  let refresh!: Promise<boolean>;
  act(() => {
    refresh = h.current.refreshProjects();
  });
  h.promptFiles.set(owner.rootPath, options.body ?? backup);
  await act(async () => {
    list.resolve([other, copy]);
    await started.promise;
  });
  expect(h.current.selectedProject).toEqual(copy);
  expect(frames.length).toBeGreaterThan(0);
  const pending = frames.slice();
  const finish = async () => {
    await act(async () => {
      read.resolve();
      await refresh;
    });
  };
  return { h, previous, pending, finish };
}

export function testWorkspaceReplacement() {
  it.each([
    "before",
    "after"
  ])("rejects a keystroke based on the previous workspace saved %s the snapshot", async (when) => {
    const { h, pending, finish } = await replaceWorkspace(undefined);
    const { value, editable } = frame();
    if (editable) fireEvent.change(textbox("Project"), { target: { value: `x${value}` } });
    if (when === "before") await act(async () => save("Project"));
    await finish();
    if (when === "after") await act(async () => save("Project"));
    expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
    expect(h.promptFiles.get(copy.rootPath)).toBe(backup);
    for (const commit of pending) expect(commit.value).toBe("");
  });

  it.each([
    "Backspace",
    "Meta+Z"
  ])("blocks edits before confirming an empty replacement, including %s", async (key) => {
    const { h, finish, previous } = await replaceWorkspace(true, { body: "" });
    const editor = textbox("Project");
    expect(editor).toBeDisabled();
    expect(screen.getByText("Loading project")).toBeVisible();
    fireEvent.keyDown(editor, { key: "x" });
    fireEvent.keyDown(editor, key === "Backspace" ? { key } : { key: "z", metaKey: true });
    await act(async () => {
      for (const source of [previous, h.current]) {
        expect(await source.updateProjectPrompt("x")).toBe(false);
        await source.updateProjectPromptPolicy({ includeGlobalPrompt: false });
      }
    });
    await finish();
    expect(textbox("Project")).toBeEnabled();
    expect(textbox("Project")).toHaveValue("");
    save("Project");
    expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
    expect(h.bridge.updateProjectPromptPolicy).not.toHaveBeenCalled();
  });

  it.each([
    true,
    false
  ])("keeps the previous draft read-only through a replacement (failed=%s)", async (fail) => {
    const draft = "original owner draft";
    const { h, pending, finish } = await replaceWorkspace(true, { draft, fail });
    for (const commit of pending) {
      expect(commit.value).toBe("");
      expect(commit.editable).toBe(false);
      expect(commit.enabled).toBe(false);
      expect(commit.checked).toBe("false");
    }
    const displaced = screen.getByRole("textbox", { name: /unsaved project prompt/i });
    expect(displaced).toHaveAttribute("readonly");
    expect(displaced).toHaveValue(draft);
    await finish();
    expect(displaced).toHaveValue(draft);
    expect(textbox("Project")).toHaveValue(fail ? "" : backup);
    if (fail) {
      expect(textbox("Project")).toBeDisabled();
      expect(h.setError).toHaveBeenCalledWith("replacement unavailable");
    }
    save("Project");
    expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
  });

  it.each([
    "summary",
    "empty",
    "direct"
  ])("invalidates writes and the old watch on a %s replacement", async (path) => {
    const h = await harness();
    await act(async () => h.current.loadProject(owner));
    const old = h.current;
    const watch = vi.mocked(h.bridge.watchPackageFiles).mock.calls.at(-1)?.[0];
    expect(watch).toBeDefined();
    await act(async () => {
      if (path === "summary") {
        vi.mocked(h.bridge.listProjects).mockResolvedValueOnce([copy]);
        await old.refreshProjectSummary(copy.rootPath);
      } else if (path === "empty") {
        old.acceptEmptyProject({ ...copy, activeCanvasId: null, taskCanvases: [] });
      } else old.setSelectedProject(copy);
    });
    expect(h.current.projectPromptPolicy).toBeNull();
    expect(h.current.projectPromptMarkdown).toBeNull();
    expect(h.current.graph).toBeNull();
    expect(h.bridge.unwatchPackageFiles).toHaveBeenCalledWith(watch);
    expect(await old.updateProjectPrompt("old")).toBe(false);
    expect(await h.current.updateProjectPrompt("new")).toBe(false);
    expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
  });

  it.each([
    "lost",
    "gained"
  ])("revokes prior content when directory evidence is %s", async (change) => {
    const h = await harness();
    const withoutIdentity = { ...project, workspaceRoot: owner.workspaceRoot };
    const [first, next] = change === "lost" ? [owner, withoutIdentity] : [withoutIdentity, owner];
    await act(async () => h.current.loadProject(first));
    const prior = h.current;
    act(() => prior.setSelectedProject(next));
    expect(h.current.selectedProject).toEqual(next);
    expect(h.current.projectPromptMarkdown).toBeNull();
    expect(h.current.projectPromptPolicy).toBeNull();
    expect(await prior.updateProjectPrompt(original)).toBe(false);
    expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
  });

  it("retires old submissions without exposing their draft or busy state to the replacement", async () => {
    const h = await harness();
    await act(async () => h.current.loadProject(owner));
    const receipt = deferred<string>();
    vi.mocked(h.bridge.updateProjectPrompt).mockReturnValueOnce(receipt.promise);
    fireEvent.change(textbox("Project"), { target: { value: "pending save" } });
    save("Project");
    h.promptFiles.set(owner.rootPath, backup);
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
      projectSnapshot({ projectPromptMarkdown: backup })
    );
    await act(async () => h.current.loadProject(copy));
    expect(textbox("Project")).toHaveValue(backup);
    expect(screen.getByRole("button", { name: "Save Project Prompt" })).toBeEnabled();
    expect(screen.getByRole("textbox", { name: /unsaved project prompt/i })).toHaveValue(
      "pending save"
    );
    await act(async () => receipt.resolve("pending save"));
    expect(textbox("Project")).toHaveValue(backup);
    expect(h.promptFiles.get(copy.rootPath)).toBe(backup);
    expect(h.bridge.updateProjectPrompt).toHaveBeenCalledExactlyOnceWith(
      owner.rootPath,
      "pending save",
      expect.objectContaining({ workspaceDirectoryIdentity: owner.workspaceDirectoryIdentity })
    );
  });

  it("preserves same-instance drafts across catalog and canvas changes", async () => {
    const h = await harness();
    await act(async () => h.current.loadProject(owner));
    fireEvent.change(textbox("Project"), { target: { value: "kept" } });
    vi.mocked(h.bridge.listProjects).mockResolvedValueOnce([{ ...owner, name: "renamed" }]);
    await act(async () => {
      await h.current.refreshProjects();
    });
    expect(textbox("Project")).toHaveValue("kept");
    await act(async () => h.current.loadProject(owner, "another"));
    expect(textbox("Project")).toHaveValue("kept");
    await act(async () => save("Project"));
    expect(h.promptFiles.get(owner.rootPath)).toBe("kept");
  });

  it("accepts a new draft and policy after refreshing the catalog before reopening", async () => {
    const { h, finish } = await replaceWorkspace(undefined);
    await finish();
    await h.openFromCatalog(other.projectId);
    expect(h.current.selectedProject).toEqual(other);
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
      projectSnapshot({
        projectPromptMarkdown: backup,
        projectPromptPolicy: { includeGlobalPrompt: true }
      })
    );
    await h.openFromCatalog(copy.projectId);
    expect(textbox("Project")).toHaveValue(backup);
    const identity = expect.objectContaining({
      workspaceDirectoryIdentity: copy.workspaceDirectoryIdentity
    });
    const fresh = "New draft for the reopened backup";
    fireEvent.change(textbox("Project"), { target: { value: fresh } });
    await act(async () => save("Project"));
    expect(h.bridge.updateProjectPrompt).toHaveBeenCalledExactlyOnceWith(
      copy.rootPath,
      fresh,
      identity
    );
    expect(h.promptFiles.get(copy.rootPath)).toBe(fresh);
    await act(async () => {
      fireEvent.click(inheritance());
    });
    expect(h.bridge.updateProjectPromptPolicy).toHaveBeenCalledExactlyOnceWith(
      copy.rootPath,
      { includeGlobalPrompt: false },
      identity
    );
    expect(inheritance()).not.toBeChecked();
  });

  it.each([
    true,
    false,
    undefined
  ])("disables inherited policy from the previous workspace while loading (file=%s)", async (initial) => {
    const { h, pending, finish } = await replaceWorkspace(initial);
    await act(async () => {
      fireEvent.click(inheritance());
    });
    await finish();
    expect(h.bridge.updateProjectPromptPolicy).not.toHaveBeenCalled();
    for (const commit of pending) expect(commit.enabled).toBe(false);
    expect(inheritance()).toBeEnabled();
    expect(inheritance()).toHaveAttribute("aria-checked", String(initial ?? true));
    expect(textbox("Project")).toHaveValue(backup);
  });
}
