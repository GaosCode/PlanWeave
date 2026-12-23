/* @vitest-environment jsdom */
import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ProjectPromptPolicy } from "@planweave-ai/runtime";
import { afterEach, expect, it, vi } from "vitest";
import { harness, save, textbox } from "./helpers/settingsPromptHarness";
import { deferred, project, projectSnapshot } from "./helpers/desktopProjectFixtures";
import { cleanupRendererTestEnvironment } from "./helpers/rendererTestEnvironment";
import { testWorkspaceReplacement } from "./helpers/settingsWorkspaceReplacement";

afterEach(cleanupRendererTestEnvironment);

testWorkspaceReplacement();

const bravo = { ...project, projectId: "P-B", rootPath: "/tmp/b", sourceRoot: "/tmp/b" };

const bravoOwner = projectInstanceIdentity(bravo);

function editProjectPrompt(value: string) {
  fireEvent.change(textbox("Project"), { target: { value } });
}

it.each([
  ["first snapshot", "withdraw"],
  ["watch registration", "withdraw"],
  ["direct read", "withdraw"],
  ["first snapshot", "keep"],
  ["first snapshot", "resolve"],
  ["first snapshot", "reject"]
] as const)("preserves save intent during the %s and after %s", async (stage, action) => {
  const h = await harness();
  const update = vi.mocked(h.bridge.updateProjectPrompt);
  const original = "Bravo\r\ninstructions";
  h.promptFiles.set(bravo.rootPath, original);
  const snapshot = deferred<ReturnType<typeof projectSnapshot>>();
  const read = deferred<string>();
  const registration = deferred<void>();
  vi.mocked(h.bridge.getDesktopProjectSnapshot).mockReturnValueOnce(snapshot.promise);
  vi.mocked(h.bridge.readProjectPrompt).mockClear().mockReturnValueOnce(read.promise);
  if (stage === "watch registration")
    vi.mocked(h.bridge.watchPackageFiles).mockClear().mockReturnValueOnce(registration.promise);
  let loading!: Promise<void>;
  act(() => {
    loading = h.current.loadProject(bravo);
  });
  if (stage !== "first snapshot")
    await act(async () => snapshot.resolve(projectSnapshot({ projectPromptMarkdown: null })));
  if (stage === "watch registration")
    await waitFor(() => expect(h.bridge.watchPackageFiles).toHaveBeenCalledOnce());
  if (stage === "direct read")
    await waitFor(() =>
      expect(h.bridge.readProjectPrompt).toHaveBeenCalledWith(bravo.rootPath, bravoOwner)
    );
  expect(textbox("Project")).toHaveValue("");
  const button = screen.getByRole("button", { name: "Save Project Prompt" });
  editProjectPrompt("x");
  if (action === "withdraw" || action === "keep") {
    save("Project");
    expect(update).not.toHaveBeenCalled();
  }
  if (action === "withdraw") editProjectPrompt("");
  await act(async () => {
    if (stage === "first snapshot")
      snapshot.resolve(projectSnapshot({ projectPromptMarkdown: original }));
    registration.resolve();
    read.resolve(original);
    await loading;
  });
  expect(button).toBeEnabled();
  if (action === "withdraw") {
    expect(textbox("Project")).toHaveValue("Bravo\ninstructions");
    save("Project");
    expect(update).not.toHaveBeenCalled();
    expect(h.promptFiles.get(bravo.rootPath)).toBe(original);
    return;
  }
  expect(textbox("Project")).toHaveValue("x");
  const receipt = deferred<string>();
  if (action !== "keep")
    update.mockImplementationOnce(async (root) => {
      const stored = await receipt.promise;
      h.promptFiles.set(root, stored);
      return stored;
    });
  await act(async () => save("Project"));
  if (action !== "keep") {
    expect(button).toBeDisabled();
    editProjectPrompt("");
    await act(async () => {
      if (action === "resolve") receipt.resolve("x");
      else receipt.reject(new Error("write failed"));
    });
    if (action === "reject") expect(h.setError).toHaveBeenCalledWith("write failed");
  }
  expect(textbox("Project")).toHaveValue(action === "reject" ? "Bravo\ninstructions" : "x");
  expect(h.promptFiles.get(bravo.rootPath)).toBe(action === "reject" ? original : "x");
  save("Project");
  expect(update).toHaveBeenCalledExactlyOnceWith(
    bravo.rootPath,
    "x",
    expect.objectContaining({ projectId: bravo.projectId })
  );
});

it.each([
  "before failure",
  "after failure",
  "during retry"
])("withdraws a draft started on unconfirmed text %s", async (when) => {
  const h = await harness();
  const initial = deferred<string>();
  vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
    projectSnapshot({ projectPromptMarkdown: null })
  );
  vi.mocked(h.bridge.readProjectPrompt).mockClear().mockReturnValueOnce(initial.promise);
  let loading!: Promise<void>;
  act(() => {
    loading = h.current.loadProject(bravo);
  });
  await waitFor(() =>
    expect(h.bridge.readProjectPrompt).toHaveBeenCalledWith(bravo.rootPath, bravoOwner)
  );
  expect(textbox("Project")).toHaveValue("");
  if (when === "before failure") editProjectPrompt("x");
  await act(async () => {
    initial.reject(new Error("unreadable"));
    await loading;
  });
  expect(h.setError).toHaveBeenCalledWith("unreadable");
  if (when === "after failure") editProjectPrompt("x");
  if (when !== "during retry") editProjectPrompt("");
  const retry = deferred<ReturnType<typeof projectSnapshot>>();
  vi.mocked(h.bridge.getDesktopProjectSnapshot).mockReturnValueOnce(retry.promise);
  let refresh!: Promise<void>;
  act(() => {
    refresh = h.current.refreshProjectDerivedState({ includePrompt: true });
  });
  if (when === "during retry") {
    editProjectPrompt("x");
    editProjectPrompt("");
  }
  await act(async () => {
    retry.resolve(projectSnapshot({ projectPromptMarkdown: "recovered" }));
    await refresh;
  });
  expect(textbox("Project")).toHaveValue("recovered");
  await act(async () => save("Project"));
  expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
});

it("leaves a healthy untouched project prompt on disk when a file notification is still pending", async () => {
  const h = await harness("global\r\nbase");
  h.promptFiles.set(project.rootPath, "externally edited");
  expect(screen.getByRole("button", { name: "Save Project Prompt" })).toBeEnabled();
  save("Project");
  expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
  expect(h.promptFiles.get(project.rootPath)).toBe("externally edited");
  expect(textbox("Project")).toHaveValue(`base-${project.rootPath}`);
  await h.publishProjectBody("externally edited");
  expect(textbox("Project")).toHaveValue("externally edited");
  await act(async () => save("Global"));
  expect(h.bridge.updateGlobalPrompt).toHaveBeenCalledExactlyOnceWith("global\r\nbase");
  fireEvent.change(textbox("Global"), { target: { value: "global\nbase!" } });
  fireEvent.change(textbox("Global"), { target: { value: "global\nbase" } });
  await act(async () => save("Global"));
  expect(h.bridge.updateGlobalPrompt).toHaveBeenNthCalledWith(2, "global\r\nbase");
});

it("keeps the original line endings on a reverted project save and writes real whitespace edits", async () => {
  const h = await harness();
  const original = "first\r\nsecond\rthird\r\n";
  const visible = "first\nsecond\nthird\n";
  await h.publishProjectBody(original);
  expect(textbox("Project")).toHaveValue(visible);
  fireEvent.change(textbox("Project"), { target: { value: `${visible}x` } });
  fireEvent.change(textbox("Project"), { target: { value: visible } });
  await act(async () => save("Project"));
  expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
  expect(h.current.projectPromptMarkdown).toBe(original);
  const changed = `${visible} \n`;
  fireEvent.change(textbox("Project"), { target: { value: changed } });
  await act(async () => save("Project"));
  expect(h.bridge.updateProjectPrompt).toHaveBeenCalledExactlyOnceWith(
    project.rootPath,
    changed,
    expect.objectContaining({ projectId: project.projectId })
  );
  expect(h.current.projectPromptMarkdown).toBe(changed);
});

it.each([
  { match: "edit", saving: false, furtherEdit: false },
  { match: "file read", saving: false, furtherEdit: false },
  { match: "file read", saving: true, furtherEdit: false },
  { match: "file read", saving: true, furtherEdit: true }
])("follows the next file change after a matching $match (saving=$saving, furtherEdit=$furtherEdit)", async ({
  match,
  saving,
  furtherEdit
}) => {
  const h = await harness();
  await h.publishProjectBody("");
  fireEvent.change(textbox("Project"), { target: { value: "x\ny" } });
  const pending = deferred<string>();
  if (saving) {
    vi.mocked(h.bridge.updateProjectPrompt).mockReturnValueOnce(pending.promise);
    save("Project");
  }
  const matched = furtherEdit ? "typed\nwhile\nsaving" : "x\ny";
  if (furtherEdit) fireEvent.change(textbox("Project"), { target: { value: matched } });
  if (match === "edit") fireEvent.change(textbox("Project"), { target: { value: "" } });
  else await h.publishProjectBody(matched.replaceAll("\n", "\r\n"));
  await h.publishProjectBody("external after match");
  expect(textbox("Project")).toHaveValue("external after match");
  if (saving) {
    await act(async () => pending.reject(new Error("late failure")));
    expect(h.setError).not.toHaveBeenCalled();
  }
  expect(screen.getByRole("button", { name: "Save Project Prompt" })).toBeEnabled();
  save("Project");
  expect(h.bridge.updateProjectPrompt).toHaveBeenCalledTimes(saving ? 1 : 0);
});

it.each([
  ["resolve", "submitted", "new file body"],
  ["reject", "submitted", "submitted draft"],
  ["conflict", "submitted", "submitted draft"],
  ["resolve", "edited again", "next draft"]
] as const)("handles an old %s for a %s form after a newer file value is published", async (outcome, form, expected) => {
  const h = await harness();
  const pending = deferred<string>();
  vi.mocked(h.bridge.updateProjectPrompt).mockReturnValueOnce(pending.promise);
  const submitted = "submitted draft";
  fireEvent.change(textbox("Project"), { target: { value: submitted } });
  save("Project");
  expect(h.bridge.updateProjectPrompt).toHaveBeenCalledWith(
    project.rootPath,
    submitted,
    expect.objectContaining({ projectId: project.projectId })
  );
  if (form === "edited again")
    fireEvent.change(textbox("Project"), { target: { value: "next draft" } });
  vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
    projectSnapshot({ projectPromptMarkdown: "new file body" })
  );
  await act(async () => h.current.refreshProjectDerivedState({ includePrompt: true }));
  expect(h.current.projectPromptMarkdown).toBe("new file body");
  await act(async () => {
    if (outcome === "resolve") pending.resolve(submitted);
    else if (outcome === "conflict")
      pending.reject({
        kind: "conflict",
        code: "project_prompt_owner_changed",
        message: "Owner changed",
        retryable: false
      });
    else pending.reject(new Error("old receipt failed"));
  });
  if (outcome === "conflict") expect(h.setError).toHaveBeenCalledWith("Owner changed");
  else expect(h.setError).not.toHaveBeenCalled();
  expect(h.current.projectPromptMarkdown).toBe("new file body");
  expect(textbox("Project")).toHaveValue(expected);
  save("Project");
  if (outcome === "resolve" && form === "submitted")
    expect(h.bridge.updateProjectPrompt).toHaveBeenCalledOnce();
  else
    expect(h.bridge.updateProjectPrompt).toHaveBeenLastCalledWith(
      project.rootPath,
      expected,
      expect.objectContaining({ projectId: project.projectId })
    );
});

it.each([
  "resolve",
  "reject"
] as const)("handles a current save %s while a subsequent file read has only started", async (outcome) => {
  const h = await harness();
  const receipt = deferred<string>();
  const read = deferred<ReturnType<typeof projectSnapshot>>();
  vi.mocked(h.bridge.updateProjectPrompt).mockReturnValueOnce(receipt.promise);
  fireEvent.change(textbox("Project"), { target: { value: "manual draft" } });
  save("Project");
  vi.mocked(h.bridge.getDesktopProjectSnapshot).mockReturnValueOnce(read.promise);
  let refresh!: Promise<void>;
  act(() => {
    refresh = h.current.refreshProjectDerivedState({ includePrompt: true });
  });
  await act(async () => {
    if (outcome === "resolve") receipt.resolve("manual draft");
    else receipt.reject(new Error("current save failed"));
  });
  if (outcome === "resolve") expect(h.current.projectPromptMarkdown).toBe("manual draft");
  else expect(h.setError).toHaveBeenCalledWith("current save failed");
  await act(async () => {
    read.resolve(projectSnapshot({ projectPromptMarkdown: "latest file authority" }));
    await refresh;
  });
  expect(textbox("Project")).toHaveValue(
    outcome === "resolve" ? "latest file authority" : "manual draft"
  );
});

it("only saves an intentional edit to the independently read prompt when the target graph cannot load", async () => {
  const h = await harness();
  vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
    projectSnapshot({
      graph: null,
      layout: null,
      projectPromptMarkdown: "partial snapshot body",
      errors: ["invalid manifest"],
      diagnostics: [
        { code: "desktop_snapshot_part_failed", path: "graph", message: "invalid manifest" }
      ]
    })
  );
  vi.mocked(h.bridge.readProjectPrompt).mockResolvedValueOnce("file after partial snapshot");
  vi.mocked(h.bridge.refreshPackageFileChanges).mockClear();
  vi.mocked(h.bridge.watchPackageFiles).mockClear();
  await act(async () => h.current.loadProject(project, "returned"));
  expect(h.current.graph).toBeNull();
  expect(h.bridge.watchPackageFiles).not.toHaveBeenCalled();
  expect(h.bridge.refreshPackageFileChanges).not.toHaveBeenCalled();
  expect(h.setError).toHaveBeenCalledWith("invalid manifest");
  expect(textbox("Project")).toHaveValue("file after partial snapshot");
  const button = screen.getByRole("button", { name: "Save Project Prompt" });
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
  fireEvent.change(textbox("Project"), { target: { value: "handwritten repair" } });
  expect(button).toBeEnabled();
  save("Project");
  expect(h.bridge.updateProjectPrompt).toHaveBeenCalledWith(
    project.rootPath,
    "handwritten repair",
    expect.objectContaining({ projectId: project.projectId })
  );
});

it("protects a pristine save while the authoritative prompt is pending and after its read fails", async () => {
  const h = await harness();
  const pending = deferred<string>();
  const read = vi
    .mocked(h.bridge.readProjectPrompt)
    .mockClear()
    .mockReturnValueOnce(pending.promise);
  const saveButton = screen.getByRole("button", { name: "Save Project Prompt" });
  let loading!: Promise<void>;
  act(() => {
    loading = h.current.loadProject(project, "returned");
  });
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  expect(saveButton).toBeDisabled();
  fireEvent.click(saveButton);
  expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
  await act(async () => {
    pending.reject(new Error("cannot read project prompt"));
    await loading;
  });
  expect(h.setError).toHaveBeenCalledWith("cannot read project prompt");
  expect(h.current.projectPromptMarkdown).toBeNull();
  expect(saveButton).toBeDisabled();
  editProjectPrompt("manually verified repair");
  expect(saveButton).toBeEnabled();
  save("Project");
  await waitFor(() =>
    expect(h.bridge.updateProjectPrompt).toHaveBeenCalledWith(
      project.rootPath,
      "manually verified repair",
      expect.objectContaining({ projectId: project.projectId })
    )
  );
});

it.each([
  "registration",
  "sync",
  "prompt verification"
] as const)("only restores pristine saving after a healthy watcher confirms the file following %s failure", async (stage) => {
  const h = await harness();
  if (stage === "registration")
    vi.mocked(h.bridge.watchPackageFiles).mockRejectedValueOnce(new Error(stage));
  else if (stage === "sync")
    vi.mocked(h.bridge.refreshPackageFileChanges).mockRejectedValueOnce(new Error(stage));
  else vi.mocked(h.bridge.readProjectPrompt).mockRejectedValueOnce(new Error(stage));
  await act(async () => h.current.loadProject(project, "returned"));
  expect(h.setError).toHaveBeenCalledWith(stage);
  expect(h.current.graph).not.toBeNull();
  const button = screen.getByRole("button", { name: "Save Project Prompt" });
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
  fireEvent.change(textbox("Project"), { target: { value: "manual repair" } });
  vi.mocked(h.bridge.updateProjectPrompt).mockRejectedValueOnce(new Error("save failed"));
  await act(async () => save("Project"));
  expect(h.setError).toHaveBeenCalledWith("save failed");
  expect(button).toBeEnabled();
  await act(async () => save("Project"));
  expect(h.current.projectPromptMarkdown).toBe("manual repair");
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(h.bridge.updateProjectPrompt).toHaveBeenCalledTimes(2);
  const registration = deferred<void>();
  vi.mocked(h.bridge.watchPackageFiles).mockReturnValueOnce(registration.promise);
  vi.mocked(h.bridge.readProjectPrompt).mockResolvedValueOnce("new disk body");
  let loading!: Promise<void>;
  act(() => {
    loading = h.current.loadProject(project, "returned");
  });
  await waitFor(() => expect(h.bridge.watchPackageFiles).toHaveBeenCalledTimes(3));
  expect(button).toBeDisabled();
  await act(async () => {
    registration.resolve();
    await loading;
  });
  expect(textbox("Project")).toHaveValue("new disk body");
  expect(button).toBeEnabled();
  save("Project");
  expect(h.bridge.updateProjectPrompt).toHaveBeenCalledTimes(2);
});

it.each([
  "before",
  "after",
  "task file before receipt",
  "task file during confirmation",
  "project file during confirmation"
] as const)("verifies disk after registration across %s", async (order) => {
  const h = await harness();
  const registration = deferred<void>();
  const receipt = deferred<string>();
  vi.mocked(h.bridge.watchPackageFiles).mockClear().mockReturnValueOnce(registration.promise);
  vi.mocked(h.bridge.updateProjectPrompt).mockReturnValueOnce(receipt.promise);
  const read = vi
    .mocked(h.bridge.readProjectPrompt)
    .mockClear()
    .mockResolvedValue("external edit after commit");
  const checking = deferred<string>();
  if (order.endsWith("during confirmation")) read.mockReturnValueOnce(checking.promise);
  let loading!: Promise<void>;
  act(() => {
    loading = h.current.loadProject(project, "returned");
  });
  await waitFor(() => expect(h.bridge.watchPackageFiles).toHaveBeenCalledOnce());
  fireEvent.change(textbox("Project"), { target: { value: "manual before watch" } });
  save("Project");
  const button = screen.getByRole("button", { name: "Save Project Prompt" });
  if (order === "before") await act(async () => receipt.resolve("manual before watch"));
  expect(button).toBeDisabled();
  await act(async () => {
    registration.resolve();
    await loading;
  });
  const notifyTaskChange = async () => {
    const currentWatch = vi.mocked(h.bridge.watchPackageFiles).mock.lastCall![0];
    act(() => h.notifyFileChange(currentWatch, "package/nodes/T-001/prompt.md"));
    vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
      projectSnapshot({ projectPromptMarkdown: "external edit after commit" })
    );
    await act(async () => h.current.refreshProjectDerivedState({ requireGraph: true }));
  };
  if (order === "task file before receipt") await notifyTaskChange();
  if (order !== "before") {
    expect(button).toBeDisabled();
    await act(async () => receipt.resolve("manual before watch"));
  }
  let expected = "external edit after commit";
  if (order.endsWith("during confirmation")) {
    expect(read).toHaveBeenCalledOnce();
    if (order === "task file during confirmation") await notifyTaskChange();
    else {
      const currentWatch = vi.mocked(h.bridge.watchPackageFiles).mock.lastCall![0];
      act(() => h.notifyFileChange(currentWatch, "policy/project-prompt.md"));
    }
    await act(async () => checking.resolve(expected));
    if (order === "project file during confirmation") {
      expect(button).toBeDisabled();
      expect(h.current.projectPromptMarkdown).not.toBe(expected);
      expected = "newer project file";
      vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
        projectSnapshot({ projectPromptMarkdown: expected })
      );
      await act(async () => h.current.refreshProjectDerivedState({ requireGraph: true }));
    }
  }
  await waitFor(() => expect(textbox("Project")).toHaveValue(expected));
  expect(button).toBeEnabled();
  save("Project");
  expect(h.bridge.updateProjectPrompt).toHaveBeenCalledOnce();
});

it("protects a notified change until a later file read verifies the same live watch", async () => {
  const h = await harness();
  const registration = vi.mocked(h.bridge.watchPackageFiles).mock.lastCall![0];
  const pending = deferred<ReturnType<typeof projectSnapshot>>();
  vi.mocked(h.bridge.getDesktopProjectSnapshot).mockReturnValueOnce(pending.promise);
  let loading!: Promise<void>;
  act(() => {
    loading = h.current.refreshProjectDerivedState({ includePrompt: true });
  });
  const button = screen.getByRole("button", { name: "Save Project Prompt" });
  act(() => h.notifyFileChange(registration, "policy/project-prompt.md"));
  expect(button).toBeDisabled();
  await act(async () => {
    pending.resolve(projectSnapshot({ projectPromptMarkdown: "read before change" }));
    await loading;
  });
  expect(button).toBeDisabled();
  expect(textbox("Project")).not.toHaveValue("read before change");
  fireEvent.change(textbox("Project"), { target: { value: "manual repair" } });
  await act(async () => save("Project"));
  expect(button).toBeDisabled();
  vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
    projectSnapshot({ projectPromptMarkdown: "current file" })
  );
  await act(async () => h.current.refreshProjectDerivedState({ requireGraph: true }));
  expect(button).toBeEnabled();
  expect(textbox("Project")).toHaveValue("current file");
  await act(async () => h.current.loadProject({ ...project, rootPath: "/other" }));
  act(() => h.notifyFileChange(registration, "policy/project-prompt.md"));
  expect(button).toBeEnabled();
  expect(textbox("Project")).toHaveValue("base-/other");
});

it("keeps the markdown verification alive while saving the independent project policy", async () => {
  const h = await harness();
  const pending = deferred<string>();
  const read = vi
    .mocked(h.bridge.readProjectPrompt)
    .mockClear()
    .mockReturnValueOnce(pending.promise);
  let loading!: Promise<void>;
  act(() => {
    loading = h.current.loadProject(project, "returned");
  });
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  await act(async () => h.current.updateProjectPromptPolicy({ includeGlobalPrompt: false }));
  await act(async () => {
    pending.resolve("external edit");
    await loading;
  });
  expect(h.current.projectPromptPolicy).toEqual({ includeGlobalPrompt: false });
  expect(textbox("Project")).toHaveValue("external edit");
  save("Project");
  expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
});

it.each([
  "pristine",
  "edited"
])("saves the correct %s draft after a single edit before watch registration", async (draft) => {
  const h = await harness();
  const release = deferred<void>();
  const watch = vi.mocked(h.bridge.watchPackageFiles);
  watch.mockClear().mockReturnValueOnce(release.promise);
  const snapshot = vi.mocked(h.bridge.getDesktopProjectSnapshot);
  snapshot.mockClear();
  let loading!: Promise<void>;
  act(() => {
    loading = h.current.loadProject(project, "returned");
  });
  await waitFor(() => expect(watch).toHaveBeenCalledOnce());
  expect(textbox("Project")).toHaveValue(`base-${project.rootPath}`);
  if (draft === "edited")
    fireEvent.change(textbox("Project"), { target: { value: "manual draft" } });
  vi.mocked(h.bridge.readProjectPrompt).mockResolvedValue("external edit");
  await act(async () => {
    release.resolve();
    await loading;
  });
  expect(h.current.projectPromptMarkdown).toBe("external edit");
  expect(snapshot).toHaveBeenCalledOnce();
  const expected = draft === "edited" ? "manual draft" : "external edit";
  expect(textbox("Project")).toHaveValue(expected);
  save("Project");
  if (draft === "edited")
    expect(h.bridge.updateProjectPrompt).toHaveBeenCalledWith(
      project.rootPath,
      expected,
      expect.objectContaining({ projectId: project.projectId })
    );
  else expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
});

it.each([
  "switch",
  "save",
  "newer read"
])("keeps the current prompt owner after a %s supersedes a delayed prompt read", async (route) => {
  const h = await harness();
  for (const outcome of ["resolve", "reject"]) {
    const pending = deferred<string>();
    const read = vi.mocked(h.bridge.readProjectPrompt);
    read.mockClear().mockReturnValueOnce(pending.promise);
    let loading!: Promise<void>;
    act(() => {
      loading = h.current.loadProject(project, "returned");
    });
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    let expected: string;
    if (route === "switch") {
      const other = { ...project, rootPath: "/other", workspaceRoot: "/other-home" };
      await act(async () => h.current.loadProject(other));
      expected = "base-/other";
    } else if (route === "save") {
      expected = "intentional draft";
      fireEvent.change(textbox("Project"), { target: { value: expected } });
      save("Project");
      await waitFor(() => expect(h.current.projectPromptMarkdown).toBe(expected));
    } else {
      expected = "newer file event";
      vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
        projectSnapshot({ projectPromptMarkdown: expected })
      );
      await act(async () => h.current.refreshProjectDerivedState({ includePrompt: true }));
    }
    h.setError.mockClear();
    const latestRegistration = vi.mocked(h.bridge.watchPackageFiles).mock.lastCall?.[0];
    await act(async () => {
      if (outcome === "resolve") pending.resolve("stale body");
      else pending.reject(new Error("stale prompt read failed"));
      await loading;
    });
    expect(h.current.projectPromptMarkdown).toBe(expected);
    expect(textbox("Project")).toHaveValue(expected);
    expect(h.setError).not.toHaveBeenCalled();
    expect(vi.mocked(h.bridge.watchPackageFiles).mock.lastCall?.[0]).toEqual(latestRegistration);
  }
});

it.each([
  "Global",
  "Project"
] as const)("preserves newer %s draft after pending save ACK", async (kind) => {
  const h = await harness();
  const pending = deferred<string>();
  if (kind === "Global")
    vi.mocked(h.bridge.updateGlobalPrompt).mockReturnValueOnce(pending.promise);
  else {
    await h.publishProjectBody("old\r\nbody");
    vi.mocked(h.bridge.updateProjectPrompt).mockReturnValueOnce(pending.promise);
  }
  const original = kind === "Global" ? h.current.globalPromptMarkdown : "old\nbody";
  fireEvent.change(textbox(kind), { target: { value: "saved-A" } });
  save(kind);
  fireEvent.change(textbox(kind), { target: { value: original } });
  if (kind === "Project") {
    await h.publishProjectBody("old\nbody");
    await h.publishProjectBody("saved-A");
  }
  await act(async () => {
    pending.resolve("saved-A");
    await pending.promise;
  });
  expect(textbox(kind)).toHaveValue(original);
  save(kind);
  if (kind === "Global") expect(h.bridge.updateGlobalPrompt).toHaveBeenLastCalledWith(original);
  else
    expect(h.bridge.updateProjectPrompt).toHaveBeenLastCalledWith(
      project.rootPath,
      original,
      expect.objectContaining({ projectId: project.projectId })
    );
});

it("discards a Project save ACK after loading another project", async () => {
  const h = await harness();
  const pending = deferred<string>();
  vi.mocked(h.bridge.updateProjectPrompt).mockReturnValueOnce(pending.promise);
  fireEvent.change(textbox("Project"), { target: { value: "saved-A" } });
  save("Project");
  const other = { ...project, projectId: "P-B", rootPath: "/tmp/b", sourceRoot: "/tmp/b" };
  await act(async () => {
    await h.current.loadProject(other);
  });
  await act(async () => {
    pending.resolve("saved-A");
    await pending.promise;
  });
  expect(h.current.projectPromptMarkdown).toBe("base-/tmp/b");
  expect(textbox("Project")).toHaveValue("base-/tmp/b");
});

it("discards a Global save ACK after changing Home", async () => {
  const h = await harness();
  const pending = deferred<string>();
  vi.mocked(h.bridge.updateGlobalPrompt).mockReturnValueOnce(pending.promise);
  fireEvent.change(textbox("Global"), { target: { value: "saved-A" } });
  save("Global");
  vi.mocked(h.bridge.readGlobalPrompt).mockResolvedValueOnce("home-B");
  h.setHome("home-b");
  await waitFor(() => expect(h.current.globalPromptMarkdown).toBe("home-B"));
  await act(async () => {
    pending.resolve("saved-A");
    await pending.promise;
  });
  expect(h.current.globalPromptMarkdown).toBe("home-B");
  expect(textbox("Global")).toHaveValue("home-B");
});

it.each([
  "Global",
  "Project"
] as const)("keeps dirty %s text through external authority and follows it when clean", async (kind) => {
  const h = await harness();
  async function publish(text: string) {
    await act(async () => {
      if (kind === "Global") await h.current.updateGlobalPrompt(text);
      else await h.current.updateProjectPrompt(text);
    });
  }
  await publish("clean-external");
  expect(textbox(kind)).toHaveValue("clean-external");
  fireEvent.change(textbox(kind), { target: { value: "dirty-local" } });
  await publish("dirty-external");
  expect(textbox(kind)).toHaveValue("dirty-local");
  await act(async () => {
    save(kind);
  });
  expect(textbox(kind)).toHaveValue("dirty-local");
  await publish("after-confirmation");
  expect(textbox(kind)).toHaveValue("after-confirmation");
});

it.each([
  "Global",
  "Project"
] as const)("preserves %s draft and exposes current save failure", async (kind) => {
  const h = await harness();
  if (kind === "Global")
    vi.mocked(h.bridge.updateGlobalPrompt).mockRejectedValueOnce(new Error("save failed"));
  else vi.mocked(h.bridge.updateProjectPrompt).mockRejectedValueOnce(new Error("save failed"));
  fireEvent.change(textbox(kind), { target: { value: "unsaved" } });
  await act(async () => {
    save(kind);
  });
  expect(textbox(kind)).toHaveValue("unsaved");
  expect(h.setError).toHaveBeenCalledWith("save failed");
  expect(screen.getByRole("button", { name: `Save ${kind} Prompt` })).toBeEnabled();
  await act(async () => {
    if (kind === "Global") await h.current.updateGlobalPrompt("external");
    else await h.current.updateProjectPrompt("external");
  });
  expect(textbox(kind)).toHaveValue("unsaved");
});

type WriteKind = "Global" | "Project" | "Policy";
function pendingWrite(h: Awaited<ReturnType<typeof harness>>, kind: WriteKind) {
  if (kind === "Policy") {
    const pending = deferred<ProjectPromptPolicy>();
    vi.mocked(h.bridge.updateProjectPromptPolicy).mockReturnValueOnce(pending.promise);
    return {
      resolve: () => pending.resolve({ includeGlobalPrompt: false }),
      reject: () => pending.reject(new Error("stale write"))
    };
  }
  const pending = deferred<string>();
  if (kind === "Global")
    vi.mocked(h.bridge.updateGlobalPrompt).mockReturnValueOnce(pending.promise);
  else vi.mocked(h.bridge.updateProjectPrompt).mockReturnValueOnce(pending.promise);
  return {
    resolve: () => pending.resolve("stale-body"),
    reject: () => pending.reject(new Error("stale write"))
  };
}
function write(h: Awaited<ReturnType<typeof harness>>, kind: WriteKind, body = "body") {
  if (kind === "Global") return h.current.updateGlobalPrompt(body);
  if (kind === "Project") return h.current.updateProjectPrompt(body);
  return h.current.updateProjectPromptPolicy({ includeGlobalPrompt: body === "latest" });
}

for (const kind of ["Global", "Project", "Policy"] as const) {
  for (const invalidation of ["scope", "roundtrip", "unmount", "newer"] as const) {
    it.each([
      "resolve",
      "reject"
    ] as const)(`ignores stale ${kind} %s after ${invalidation}`, async (outcome) => {
      const h = await harness();
      const pending = pendingWrite(h, kind);
      let task!: Promise<unknown>;
      act(() => {
        task = write(h, kind);
      });
      const observed = task.catch((error: unknown) => error);
      if (invalidation === "unmount") h.view.unmount();
      else if (invalidation === "newer") {
        await act(async () => {
          await write(h, kind, "latest");
        });
      } else if (kind === "Global") {
        vi.mocked(h.bridge.readGlobalPrompt).mockResolvedValue("other-home");
        h.setHome("home-b");
        await waitFor(() => expect(h.current.globalPromptMarkdown).toBe("other-home"));
        if (invalidation === "roundtrip") {
          h.setHome("home-a");
          await waitFor(() => expect(h.current.globalPromptMarkdown).toBe("other-home"));
        }
      } else {
        await act(async () => {
          await h.current.loadProject({
            ...project,
            rootPath: "/tmp/b",
            sourceRoot: "/tmp/b",
            projectId: "P-B"
          });
        });
        if (invalidation === "roundtrip")
          await act(async () => {
            await h.current.loadProject(project);
          });
      }
      const expectedMarkdown =
        kind === "Global" ? h.current.globalPromptMarkdown : h.current.projectPromptMarkdown;
      const expectedPolicy = h.current.projectPromptPolicy;
      h.setError.mockClear();
      await act(async () => {
        pending[outcome]();
        await observed;
      });
      expect(h.setError).not.toHaveBeenCalled();
      if (invalidation !== "unmount") {
        if (kind === "Policy") expect(h.current.projectPromptPolicy).toEqual(expectedPolicy);
        else {
          expect(
            kind === "Global" ? h.current.globalPromptMarkdown : h.current.projectPromptMarkdown
          ).toBe(expectedMarkdown);
          expect(textbox(kind)).toHaveValue(expectedMarkdown ?? "");
        }
      }
    });
  }
}

it.each([
  "Global",
  "Project"
] as const)("old %s finally does not clear a new scope's saving state", async (kind) => {
  const h = await harness();
  const old = pendingWrite(h, kind);
  fireEvent.change(textbox(kind), { target: { value: "old" } });
  save(kind);
  if (kind === "Global") {
    h.setHome("home-b");
    await waitFor(() => expect(h.current.globalPromptMarkdown).toBe("global-base"));
  } else
    await act(async () => {
      await h.current.loadProject({
        ...project,
        rootPath: "/tmp/b",
        sourceRoot: "/tmp/b",
        projectId: "P-B"
      });
    });
  const next = pendingWrite(h, kind);
  fireEvent.change(textbox(kind), { target: { value: "new" } });
  save(kind);
  await act(async () => {
    old.resolve();
  });
  expect(textbox(kind)).toHaveValue("new");
  expect(screen.getByRole("button", { name: `Save ${kind} Prompt` })).toBeDisabled();
  await act(async () => {
    next.resolve();
  });
  expect(screen.getByRole("button", { name: `Save ${kind} Prompt` })).toBeEnabled();
});

it("keeps prompt and policy writes independent within the same project", async () => {
  const h = await harness();
  const pending = pendingWrite(h, "Project");
  let task!: Promise<unknown>;
  act(() => {
    task = h.current.updateProjectPrompt("text");
  });
  await act(async () => {
    await h.current.updateProjectPromptPolicy({ includeGlobalPrompt: false });
  });
  await act(async () => {
    pending.resolve();
    await task;
  });
  expect(h.current.projectPromptMarkdown).toBe("stale-body");
  expect(h.current.projectPromptPolicy).toEqual({ includeGlobalPrompt: false });
});

it.each([
  "Project",
  "Policy"
] as const)("reloads %s authority in new Home and discards old write ACK", async (kind) => {
  const h = await harness();
  const pending = pendingWrite(h, kind);
  let task!: Promise<unknown>;
  act(() => {
    task = write(h, kind);
  });
  vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
    projectSnapshot({
      projectPromptMarkdown: "new-home-project",
      projectPromptPolicy: { includeGlobalPrompt: true }
    })
  );
  vi.mocked(h.bridge.readProjectPrompt).mockResolvedValueOnce("new-home-project");
  await h.selectProjectInHome("home-b");
  expect(h.current.projectPromptMarkdown).toBe("new-home-project");
  await act(async () => {
    pending.resolve();
    await task;
  });
  expect(h.current.projectPromptMarkdown).toBe("new-home-project");
  expect(h.current.projectPromptPolicy).toEqual({ includeGlobalPrompt: true });
  expect(textbox("Project")).toHaveValue("new-home-project");
});

it.each([
  "Project",
  "Policy"
] as const)("ignores old %s failure after Home switch", async (kind) => {
  const h = await harness();
  const pending = pendingWrite(h, kind);
  let task!: Promise<unknown>;
  act(() => {
    task = write(h, kind);
  });
  const observed = task.catch((caught: unknown) => caught);
  await h.selectProjectInHome("home-b");
  expect(h.bridge.getDesktopProjectSnapshot).toHaveBeenCalledTimes(2);
  h.setError.mockClear();
  await act(async () => {
    pending.reject();
    await observed;
  });
  expect(h.setError).not.toHaveBeenCalled();
});

it("saves and reports policy errors through the Settings switch's production hook", async () => {
  const h = await harness();
  await act(async () => {
    fireEvent.click(screen.getByRole("switch", { name: "Inherit global prompt" }));
  });
  expect(h.bridge.updateProjectPromptPolicy).toHaveBeenCalledWith(
    project.rootPath,
    {
      includeGlobalPrompt: false
    },
    expect.objectContaining({ projectId: project.projectId, workspaceRoot: project.workspaceRoot })
  );
  expect(screen.getByRole("switch", { name: "Inherit global prompt" })).not.toBeChecked();
  vi.mocked(h.bridge.updateProjectPromptPolicy).mockRejectedValueOnce(new Error("policy failed"));
  await act(async () => {
    fireEvent.click(screen.getByRole("switch", { name: "Inherit global prompt" }));
  });
  expect(h.setError).toHaveBeenCalledWith("policy failed");
  expect(screen.getByRole("switch", { name: "Inherit global prompt" })).not.toBeChecked();
});

it.each([
  "Global",
  "Project"
] as const)("does not publish a pending %s UI save failure after unmount", async (kind) => {
  const h = await harness();
  const pending = pendingWrite(h, kind);
  fireEvent.change(textbox(kind), { target: { value: "pending" } });
  save(kind);
  h.view.unmount();
  h.setError.mockClear();
  await act(async () => {
    pending.reject();
  });
  expect(h.setError).not.toHaveBeenCalled();
});

it.each([
  "resolve",
  "reject"
] as const)("Project Home switch protects new draft/saving from old UI %s", async (outcome) => {
  const h = await harness();
  const old = pendingWrite(h, "Project");
  fireEvent.change(textbox("Project"), { target: { value: "home-A-save" } });
  save("Project");
  vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
    projectSnapshot({
      projectPromptMarkdown: "home-B-base",
      projectPromptPolicy: { includeGlobalPrompt: true }
    })
  );
  vi.mocked(h.bridge.readProjectPrompt).mockResolvedValueOnce("home-B-base");
  await h.selectProjectInHome("home-b");
  expect(textbox("Project")).toHaveValue("home-B-base");
  const next = pendingWrite(h, "Project");
  fireEvent.change(textbox("Project"), { target: { value: "home-B-draft" } });
  save("Project");
  h.setError.mockClear();
  await act(async () => {
    old[outcome]();
  });
  expect(h.setError).not.toHaveBeenCalled();
  expect(textbox("Project")).toHaveValue("home-B-draft");
  expect(screen.getByRole("button", { name: "Save Project Prompt" })).toBeDisabled();
  await act(async () => {
    next.resolve();
  });
  expect(screen.getByRole("button", { name: "Save Project Prompt" })).toBeEnabled();
});

it.each([
  "Global",
  "Project"
] as const)("retains unconfirmed %s draft when another owner write supersedes UI save, then accepts retry", async (kind) => {
  const h = await harness();
  const old = pendingWrite(h, kind);
  fireEvent.change(textbox(kind), { target: { value: "pending-local" } });
  save(kind);
  await act(async () => {
    await write(h, kind, "newer-authority");
  });
  expect(textbox(kind)).toHaveValue("pending-local");
  await act(async () => {
    old.resolve();
  });
  expect(textbox(kind)).toHaveValue("pending-local");
  await act(async () => {
    save(kind);
  });
  expect(textbox(kind)).toHaveValue("pending-local");
  await act(async () => {
    await write(h, kind, "after-accepted-retry");
  });
  expect(textbox(kind)).toHaveValue("after-accepted-retry");
});
