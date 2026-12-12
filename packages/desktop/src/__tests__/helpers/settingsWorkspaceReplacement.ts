import { testDesktopSessionInterleavings } from "./desktopSessionInterleavings";
import { testPromptDraftScenarios } from "./settingsPromptDraftScenarios";
import { act, fireEvent, screen } from "@testing-library/react";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import { expect, it, vi } from "vitest";
import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { deferred, project, projectSnapshot, successfulFileSync } from "./desktopProjectFixtures";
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

async function staleCatalog() {
  const h = await harness();
  h.promptFiles.set(owner.rootPath, original);
  vi.mocked(h.bridge.listProjects).mockResolvedValueOnce([owner, other]);
  await act(async () => {
    await h.current.refreshProjects({ selectProjectId: owner.projectId });
  });
  expect(h.current.selectedProject).toEqual(owner);
  const previous = h.current;
  vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValue(owner.activeCanvasId);
  await h.openFromCatalog(other.projectId);
  expect(h.current.selectedProject).toEqual(other);
  h.promptFiles.set(copy.rootPath, backup);
  vi.mocked(h.bridge.getProjectOverview).mockResolvedValue(copy);
  vi.mocked(h.bridge.getActiveTaskCanvasId).mockClear();
  vi.mocked(h.bridge.listProjects).mockClear();
  vi.mocked(h.bridge.selectTaskCanvas).mockImplementation(async (_, canvasId) => canvasId);
  vi.mocked(h.bridge.getDesktopProjectSnapshot)
    .mockClear()
    .mockResolvedValue(
      projectSnapshot({
        projectPromptMarkdown: backup,
        projectPromptPolicy: { includeGlobalPrompt: true }
      })
    );
  return { h, previous };
}

export function testWorkspaceReplacement() {
  it.each([
    "refresh",
    "open"
  ] as const)("allows explicit creation after a verified missing body on %s", async (method) => {
    const h = await harness();
    vi.mocked(h.bridge.listProjects).mockResolvedValue([owner]);
    await act(async () => {
      await h.current.refreshProjects({ selectProjectId: owner.projectId });
    });
    fireEvent.change(textbox("Project"), { target: { value: "Original draft" } });
    const { DesktopCommandError } = await import("../../shared/desktopCommandFailure");
    if (method === "open")
      vi.mocked(h.bridge.refreshPackageFileChanges).mockResolvedValue({
        ...successfulFileSync,
        fullRefresh: true
      });
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValue(
      projectSnapshot({ projectPromptMissing: method === "open" ? true : undefined })
    );
    vi.mocked(h.bridge.readProjectPrompt).mockRejectedValue(
      new DesktopCommandError({
        kind: "project_prompt_missing",
        code: "ENOENT",
        message: "Missing",
        retryable: false
      })
    );
    vi.mocked(h.bridge.getProjectOverview).mockResolvedValue(copy);
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValue(copy.activeCanvasId);
    vi.mocked(h.bridge.listProjects).mockResolvedValue([copy]);
    if (method === "refresh")
      await act(async () => {
        await h.current.refreshProjects();
      });
    else await h.openFromCatalog(owner.projectId);
    expect(h.current.selectedProject).toEqual(copy);
    expect(screen.getByDisplayValue("Original draft")).toHaveAttribute("readonly");
    expect(frame()).toMatchObject({ editable: true, value: "" });
    await act(async () => save("Project"));
    expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
    fireEvent.change(textbox("Project"), { target: { value: "New body" } });
    await act(async () => save("Project"));
    expect(h.bridge.updateProjectPrompt).toHaveBeenCalledExactlyOnceWith(
      copy.rootPath,
      "New body",
      projectInstanceIdentity(copy)
    );
  });
  it.each([
    "EACCES",
    "EISDIR",
    "ENOTDIR",
    "ENOENT"
  ])("retries unconfirmed %s independently on refresh", async (code) => {
    const h = await harness();
    await act(async () => h.current.loadProject(owner));
    const { DesktopCommandError } = await import("../../shared/desktopCommandFailure");
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValue(
      projectSnapshot({ projectPromptMissing: true })
    );
    vi.mocked(h.bridge.readProjectPrompt).mockRejectedValue(
      new DesktopCommandError({ kind: "unknown", code, message: "ENOENT", retryable: false })
    );
    vi.mocked(h.bridge.listProjects).mockResolvedValue([copy]);
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValue(copy.activeCanvasId);
    await act(async () => {
      await h.current.refreshProjects();
    });
    expect(frame().editable).toBe(false);
    expect(h.current.projectPromptMarkdown).toBeNull();
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValue(
      projectSnapshot({ projectPromptMarkdown: backup })
    );
    vi.mocked(h.bridge.readProjectPrompt).mockResolvedValue(backup);
    await act(async () => {
      await h.current.refreshProjects();
    });
    expect(frame()).toMatchObject({ editable: true, value: backup });
    expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
  });
  it.each([
    "new read",
    "new selection"
  ])("ignores a missing prompt retry after a %s", async (next) => {
    const h = await harness();
    await act(async () => h.current.loadProject(owner));
    vi.mocked(h.bridge.listProjects).mockResolvedValue([copy, other]);
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValue(copy.activeCanvasId);
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(projectSnapshot());
    vi.mocked(h.bridge.readProjectPrompt).mockRejectedValueOnce(new Error("unavailable"));
    await act(async () => {
      await h.current.refreshProjects();
    });
    expect(frame().editable).toBe(false);
    const started = deferred<void>();
    const pending = deferred<string>();
    vi.mocked(h.bridge.readProjectPrompt).mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    let refresh!: Promise<boolean>;
    await act(async () => {
      refresh = h.current.refreshProjects();
      await started.promise;
    });
    if (next === "new selection") await act(async () => h.current.loadProject(other));
    else await h.publishProjectBody(backup);
    const before = frame();
    expect(before.editable).toBe(true);
    const { DesktopCommandError } = await import("../../shared/desktopCommandFailure");
    await act(async () => {
      pending.reject(
        new DesktopCommandError({
          kind: "project_prompt_missing",
          code: "ENOENT",
          message: "late failure",
          retryable: false
        })
      );
      await refresh;
    });
    expect(frame()).toEqual(before);
    expect(h.error).not.toBe("late failure");
  });
  testPromptDraftScenarios();
  testDesktopSessionInterleavings();
  it.each([
    "name",
    "canvas"
  ])("opens a restored workspace by %s without a catalog refresh and saves using the new owner", async (mode) => {
    const { h, previous } = await staleCatalog();
    await h.openFromCatalog(owner.projectId, mode === "canvas" ? "canvas-main" : undefined);
    const identity = projectInstanceIdentity(copy);
    expect(h.current.selectedProject).toEqual(copy);
    expect(h.current.projects.filter((entry) => entry.projectId === copy.projectId)).toEqual([
      copy
    ]);
    expect(h.bridge.listProjects).not.toHaveBeenCalled();
    expect(h.bridge.getProjectOverview).toHaveBeenCalledExactlyOnceWith({
      projectId: owner.projectId
    });
    expect(h.bridge.getActiveTaskCanvasId).toHaveBeenCalledExactlyOnceWith(copy.rootPath, identity);
    if (mode === "name") expect(h.bridge.selectTaskCanvas).not.toHaveBeenCalled();
    else
      expect(h.bridge.selectTaskCanvas).toHaveBeenCalledExactlyOnceWith(
        copy.rootPath,
        "canvas-main",
        identity
      );
    expect(h.bridge.getDesktopProjectSnapshot).toHaveBeenCalledExactlyOnceWith(
      { projectRoot: copy.rootPath, canvasId: "canvas-main" },
      identity
    );
    expect(textbox("Project")).toHaveValue(backup);
    expect(await previous.updateProjectPrompt("old")).toBe(false);
    const text = "Newly opened backup draft";
    fireEvent.change(textbox("Project"), { target: { value: text } });
    await act(async () => save("Project"));
    expect(h.bridge.updateProjectPrompt).toHaveBeenCalledExactlyOnceWith(
      copy.rootPath,
      text,
      identity
    );
    expect(h.promptFiles.get(copy.rootPath)).toBe(text);
    for (const flag of [false, true]) {
      await act(async () => {
        fireEvent.click(inheritance());
      });
      expect(h.bridge.updateProjectPromptPolicy).toHaveBeenLastCalledWith(
        copy.rootPath,
        { includeGlobalPrompt: flag },
        identity
      );
      expect(inheritance()).toHaveAttribute("aria-checked", String(flag));
    }
  });

  it.each([
    "resolve",
    "reject"
  ])("discards a pending workspace overview on newer navigation before %s", async (outcome) => {
    const { h } = await staleCatalog();
    const pending = deferred<DesktopProjectSummary>();
    vi.mocked(h.bridge.getProjectOverview).mockReturnValueOnce(pending.promise);
    const opening = h.openFromCatalog(owner.projectId);
    expect(h.bridge.getProjectOverview).toHaveBeenCalledOnce();
    h.current.beginProjectNavigation();
    if (outcome === "resolve") pending.resolve(copy);
    else pending.reject(new Error("stale"));
    await opening;
    expect(h.current.selectedProject).toEqual(other);
    expect(h.bridge.getActiveTaskCanvasId).not.toHaveBeenCalled();
    expect(h.error).toBeNull();
  });
  it.each([
    { ...copy, createdAt: "2026-11-01T12:34:56.000Z" },
    { ...copy, workspaceDirectoryIdentity: undefined },
    { ...copy, workspaceRoot: "/elsewhere/projects/registered" }
  ])("refuses a recycled or unverifiable registry entry %#", async (replacement) => {
    const { h } = await staleCatalog();
    vi.mocked(h.bridge.getProjectOverview).mockResolvedValueOnce(replacement);
    await h.openFromCatalog(owner.projectId, "canvas-main");
    expect(h.current.selectedProject).toEqual(other);
    expect(h.bridge.selectTaskCanvas).not.toHaveBeenCalled();
    expect(h.bridge.getDesktopProjectSnapshot).not.toHaveBeenCalled();
    expect(h.error).toContain("registration changed");
  });

  it("waits for the requested workspace write before verifying a restored canvas", async () => {
    const { h } = await staleCatalog();
    const write = deferred<string>();
    const finish = h.current.trackCanvasWrite(owner.workspaceRoot, {
      isCurrent: () => true,
      result: write.promise
    });
    const opening = h.openFromCatalog(owner.projectId, "canvas-main");
    expect(h.bridge.getProjectOverview).not.toHaveBeenCalled();
    expect(h.bridge.selectTaskCanvas).not.toHaveBeenCalled();
    finish();
    write.resolve("canvas-main");
    await opening;
    expect(h.current.selectedProject).toEqual(copy);
    expect(h.bridge.selectTaskCanvas).toHaveBeenCalledExactlyOnceWith(
      copy.rootPath,
      "canvas-main",
      projectInstanceIdentity(copy)
    );
  });
  it("does not adopt a second replacement when the overview is already stale", async () => {
    const { h } = await staleCatalog();
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockRejectedValueOnce({
      kind: "conflict",
      code: "project_read_owner_changed",
      message: "changed again",
      retryable: false
    });
    await h.openFromCatalog(owner.projectId);
    expect(h.bridge.getProjectOverview).toHaveBeenCalledOnce();
    expect(h.current.selectedProject).toEqual(other);
    expect(h.bridge.getDesktopProjectSnapshot).not.toHaveBeenCalled();
    expect(h.error).toBe("changed again");
  });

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
    expect(screen.getByRole("alert")).toHaveTextContent(owner.name);
    await finish();
    expect(displaced).toHaveValue(draft);
    expect(textbox("Project")).toHaveValue(fail ? "" : backup);
    if (fail) {
      expect(textbox("Project")).toBeDisabled();
      expect(h.setError).toHaveBeenCalledWith("replacement unavailable");
      expect(screen.getByText(/The project prompt could not be read/)).toBeVisible();
    }
    save("Project");
    expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
    h.setHome("another-home");
    expect(screen.queryByRole("textbox", { name: /unsaved project prompt/i })).toBeNull();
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
    vi.mocked(h.bridge.getProjectOverview).mockResolvedValue(copy);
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
