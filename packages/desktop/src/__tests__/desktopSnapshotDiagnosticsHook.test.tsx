/* @vitest-environment jsdom */

import { testPromptErrorOrder } from "./helpers/promptErrorOrder";
import { harness, save, textbox } from "./helpers/settingsPromptHarness";
import { act, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import type { DesktopGraphDiagnostics } from "@planweave-ai/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopBridgeMock } from "./desktopBridgeMock";
import {
  deferred,
  project,
  projectSnapshot,
  projectDiagnostics
} from "./helpers/desktopProjectFixtures";
import { graph } from "./helpers/graphFixtures";
import { cleanupRendererTestEnvironment } from "./helpers/rendererTestEnvironment";
import { createTranslator } from "../renderer/i18n";

afterEach(cleanupRendererTestEnvironment);

function failedSnapshot(parts: string[]) {
  return projectSnapshot({
    diagnostics: parts.map((path) => ({
      code: "desktop_snapshot_part_failed",
      path,
      message: `${path} failure`
    })),
    errors: parts.map((path) => `${path}: ${path} failure`)
  });
}

async function mountProject(bridge: ReturnType<typeof createDesktopBridgeMock>) {
  vi.stubGlobal("planweave", bridge);
  vi.resetModules();
  const { useDesktopProject } = await import("../renderer/hooks/useDesktopProject");
  const setError = vi.fn();
  const t = createTranslator("en");
  const updateSettings = vi.fn();
  const hook = renderHook(() =>
    useDesktopProject({ planweaveHome: "", setError, t, updateSettings })
  );
  await waitFor(() => expect(hook.result.current.projectLoading).toBe(false));
  return { ...hook, setError };
}

describe("snapshot diagnostics ownership", () => {
  it.each([
    "graph",
    "derived",
    "layout"
  ])("only reports still-owned failures after %s refresh", async (writer) => {
    const pending = deferred<ReturnType<typeof projectSnapshot>>();
    const latestGraph = { ...graph, graphVersion: "latest" };
    const bridge = createDesktopBridgeMock({
      listProjects: vi.fn().mockResolvedValue([]),
      getDesktopProjectSnapshot: vi
        .fn()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValue(projectSnapshot({ graph: latestGraph })),
      getGraphViewModel: vi.fn().mockResolvedValue(latestGraph)
    });
    const { result, setError } = await mountProject(bridge);
    let loading!: Promise<void>;
    act(() => {
      loading = result.current.loadProject(project);
    });
    await act(async () => {
      if (writer === "graph") await result.current.refreshGraph();
      else await result.current.refreshProjectDerivedState({ includeLayout: writer === "layout" });
    });
    setError.mockClear();
    await act(async () => {
      pending.resolve({
        ...failedSnapshot(["graph", "layout", "projectPromptMarkdown", "todoGroups"]),
        graph: null
      });
      await loading;
    });
    const expectedParts =
      writer === "graph"
        ? ["layout", "projectPromptMarkdown", "todoGroups"]
        : writer === "derived"
          ? ["layout", "projectPromptMarkdown"]
          : ["projectPromptMarkdown"];
    expect(result.current.graph).toBe(latestGraph);
    expect(result.current.projectDiagnostics.map((issue) => issue.path)).toEqual(expectedParts);
    expect(setError).toHaveBeenCalledExactlyOnceWith(
      expectedParts.map((part) => `${part}: ${part} failure`).join("\n")
    );
  });

  it.each([
    "load",
    "derived"
  ])("rechecks error ownership after %s waits for graph diagnostics", async (entry) => {
    const pendingDiagnostics = deferred<DesktopGraphDiagnostics>();
    const bridge = createDesktopBridgeMock({
      listProjects: vi.fn().mockResolvedValue([]),
      getDesktopProjectSnapshot: vi.fn().mockResolvedValue(projectSnapshot())
    });
    const { result, setError } = await mountProject(bridge);
    await act(async () => {
      await result.current.loadProject(project);
    });
    vi.mocked(bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(failedSnapshot(["layout"]));
    vi.mocked(bridge.getDesktopGraphDiagnostics).mockReturnValueOnce(pendingDiagnostics.promise);
    let oldRequest!: Promise<void>;
    await act(async () => {
      oldRequest =
        entry === "load"
          ? result.current.loadProject(project)
          : result.current.refreshProjectDerivedState({ includeLayout: true });
    });
    const latestDiagnostic = {
      code: "desktop_snapshot_part_failed",
      path: "layout",
      message: "current layout failure"
    };
    vi.mocked(bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
      projectSnapshot({
        diagnostics: [latestDiagnostic],
        errors: ["layout: current layout failure"]
      })
    );
    await act(async () => {
      await result.current.refreshProjectDerivedState({ includeLayout: true });
    });
    expect(setError).toHaveBeenLastCalledWith("layout: current layout failure");
    setError.mockClear();
    await act(async () => {
      pendingDiagnostics.resolve(projectDiagnostics());
      await oldRequest;
    });
    expect(setError).not.toHaveBeenCalled();
    expect(result.current.projectDiagnostics).toEqual([latestDiagnostic]);
  });
});

async function mountOwnedSession(initial?: ReturnType<typeof projectSnapshot>) {
  const snapshot =
    initial ??
    projectSnapshot({
      projectPromptPolicy: { includeGlobalPrompt: true },
      projectPromptMarkdown: "first"
    });
  const api = createDesktopBridgeMock({
    listProjects: vi.fn().mockResolvedValue([project]),
    getDesktopProjectSnapshot: vi.fn().mockResolvedValue(snapshot),
    readProjectPrompt: initial
      ? vi.fn().mockRejectedValue(new Error("ENOENT direct prompt"))
      : vi.fn().mockResolvedValue("first")
  });
  vi.stubGlobal("planweave", api);
  vi.resetModules();
  const { useDesktopProject } = await import("../renderer/hooks/useDesktopProject");
  const { useDesktopErrorState } = await import("../renderer/hooks/useDesktopErrorState");
  const t = createTranslator("en"),
    updateSettings = vi.fn();
  const hook = renderHook(
    () => {
      const errors = useDesktopErrorState();
      return {
        ...errors,
        ...useDesktopProject({ planweaveHome: "home", t, updateSettings, ...errors })
      };
    },
    { reactStrictMode: true }
  );
  await waitFor(() => expect(hook.result.current.projectLoading).toBe(false));
  expect(hook.result.current.graph).toBe(graph);
  return { ...hook, api };
}

describe("repairing an unavailable project prompt", () => {
  it("shows other failures from the same read that confirmed a repaired prompt", async () => {
    const { result, api } = await mountOwnedSession({
      ...failedSnapshot(["projectPromptMarkdown"]),
      projectPromptMarkdown: null
    });
    expect(result.current.error).toContain("projectPromptMarkdown failure");
    vi.mocked(api.getDesktopProjectSnapshot).mockResolvedValueOnce({
      ...failedSnapshot(["layout"]),
      projectPromptMarkdown: "recovered"
    });
    await act(async () => {
      await result.current.refreshProjectDerivedState({ includePrompt: true, includeLayout: true });
    });
    expect(result.current.projectPromptMarkdown).toBe("recovered");
    expect(result.current.error).toBe("layout: layout failure");
    expect(result.current.projectDiagnostics.map((item) => item.path)).toEqual(["layout"]);
  });

  it.each([
    "only",
    "mixed",
    "newer",
    "failed"
  ])("retires only the confirmed read error on %s", async (variant) => {
    const snapshot = failedSnapshot(
      variant === "mixed"
        ? ["layout", "projectPromptMarkdown", "projectPromptPolicy"]
        : ["projectPromptMarkdown"]
    );
    snapshot.projectPromptMarkdown = null;
    const { result, api } = await mountOwnedSession(snapshot);
    expect(result.current.error).toContain("projectPromptMarkdown: projectPromptMarkdown failure");
    const original = result.current.error;
    const pending = deferred<string>();
    vi.mocked(api.updateProjectPrompt).mockReturnValueOnce(pending.promise);
    let save!: Promise<boolean>;
    act(() => {
      save = result.current.updateProjectPrompt("repaired");
    });
    if (variant === "newer") act(() => result.current.setError(original));
    await act(async () => {
      if (variant === "failed") {
        pending.reject(new Error("write failed"));
        await expect(save).rejects.toThrow("write failed");
      } else {
        pending.resolve("repaired");
        expect(await save).toBe(true);
      }
    });
    if (variant === "failed") {
      expect(result.current.error).toBe("write failed");
      expect(result.current.projectDiagnostics.map((item) => item.path)).toEqual([
        "projectPromptMarkdown"
      ]);
    } else {
      expect(result.current.projectPromptMarkdown).toBe("repaired");
      expect(result.current.projectDiagnostics.map((item) => item.path)).toEqual(
        variant === "mixed" ? ["layout", "projectPromptPolicy"] : []
      );
      expect(result.current.error).toBe(
        variant === "mixed"
          ? "layout: layout failure\nprojectPromptPolicy: projectPromptPolicy failure"
          : variant === "newer"
            ? original
            : null
      );
    }
  });
});

describe("publication order within one selection", () => {
  it.each([
    "resolve",
    "reject"
  ])("checks the last policy %s independently of a newer snapshot", async (outcome) => {
    const { result, api } = await mountOwnedSession();
    const pending = deferred<{ includeGlobalPrompt: boolean }>();
    vi.mocked(api.updateProjectPromptPolicy).mockReturnValueOnce(pending.promise);
    vi.mocked(api.readProjectPromptPolicy).mockResolvedValueOnce({ includeGlobalPrompt: true });
    let save!: Promise<void>;
    act(() => {
      save = result.current.updateProjectPromptPolicy({ includeGlobalPrompt: false });
    });
    await act(async () => {
      await result.current.refreshProjectDerivedState({ includePrompt: true });
    });
    await act(async () => {
      if (outcome === "resolve") pending.resolve({ includeGlobalPrompt: false });
      else pending.reject(new Error("policy failure"));
      await save;
    });
    expect(result.current.projectPromptPolicy).toEqual({ includeGlobalPrompt: true });
    expect(result.current.error).toBe(outcome === "reject" ? "policy failure" : null);
  });

  it.each([
    "resolve",
    "reject"
  ])("ends manual refresh when a summary takes over before %s", async (outcome) => {
    const { result, api } = await mountOwnedSession();
    const pending = deferred<(typeof project)[]>();
    vi.mocked(api.listProjects).mockReturnValueOnce(pending.promise);
    let refresh!: Promise<unknown>;
    act(() => {
      refresh = result.current.refreshProjects();
    });
    expect(result.current.projectRefreshing).toBe(true);
    await act(async () => {
      await result.current.refreshProjectSummary(project.rootPath);
    });
    await act(async () => {
      if (outcome === "resolve") pending.resolve([]);
      else pending.reject(new Error("older list failed"));
      await refresh;
    });
    expect(result.current.projectRefreshing).toBe(false);
    expect(result.current.graph).toBe(graph);
    expect(result.current.error).toBeNull();
  });

  it("protects a newer navigation from a late summary for a different canvas", async () => {
    const { result, api } = await mountOwnedSession();
    const pending = deferred<(typeof project)[]>();
    vi.mocked(api.listProjects).mockReturnValueOnce(pending.promise);
    const summary = result.current.refreshProjectSummary(project.rootPath, "old");
    const newer = result.current.beginProjectNavigation();
    await act(async () => {
      pending.resolve([project]);
      await summary;
    });
    expect(newer.isCurrent()).toBe(true);
    expect(result.current.selectedCanvasId).toBe(project.activeCanvasId);
    expect(result.current.graph).toBe(graph);
  });

  it("discards old graph and summary refresh callbacks invoked after workspace replacement", async () => {
    const { result, api } = await mountOwnedSession();
    const old = result.current;
    const copy = { ...project, workspaceDirectoryIdentity: { dev: 1, ino: 2, birthtimeMs: 3 } };
    await act(async () => {
      await result.current.loadProject(copy);
    });
    vi.mocked(api.listProjects).mockClear();
    vi.mocked(api.getGraphViewModel).mockResolvedValueOnce({ ...graph, graphVersion: "removed" });
    await act(async () => {
      await old.refreshGraph();
      await old.refreshProjectSummary(project.rootPath);
    });
    expect(api.getGraphViewModel).not.toHaveBeenCalled();
    expect(api.listProjects).not.toHaveBeenCalled();
    expect(result.current.selectedProject).toEqual(copy);
    expect(result.current.graph).toBe(graph);
  });

  it.each([
    "snapshot",
    "watch"
  ])("keeps a manual refresh error when older %s fails", async (domain) => {
    const { result, api } = await mountOwnedSession();
    const watch = deferred<void>();
    const snapshot = deferred<ReturnType<typeof projectSnapshot>>();
    if (domain === "snapshot")
      vi.mocked(api.getDesktopProjectSnapshot).mockReturnValueOnce(snapshot.promise);
    else vi.mocked(api.watchRuntimeState).mockReturnValueOnce(watch.promise);
    let active!: Promise<void>;
    await act(async () => {
      active = result.current.loadProject({
        ...project,
        rootPath: "/other",
        workspaceRoot: "/other"
      });
    });
    vi.mocked(api.listProjects).mockRejectedValueOnce(new Error("manual refresh failure"));
    await act(async () => {
      await result.current.refreshProjects();
    });
    expect(result.current.error).toBe("manual refresh failure");
    await act(async () => {
      (domain === "snapshot" ? snapshot : watch).reject(new Error("late background failure"));
      await active;
    });
    expect(result.current.error).toBe("manual refresh failure");
    expect(result.current.projectLoading).toBe(false);
  });
});

it("reports a conflict on the latest policy write even after a fresh policy is published", async () => {
  const { result, api } = await mountOwnedSession();
  const { DesktopCommandError } = await import("../shared/desktopCommandFailure");
  const pending = deferred<{ includeGlobalPrompt: boolean }>();
  vi.mocked(api.updateProjectPromptPolicy).mockReturnValueOnce(pending.promise);
  const write = result.current.updateProjectPromptPolicy({ includeGlobalPrompt: false });
  await act(async () => {
    await result.current.refreshProjectDerivedState({ includePrompt: true });
  });
  await act(async () => {
    pending.reject(
      new DesktopCommandError({
        kind: "conflict",
        code: "project_prompt_owner_changed",
        message: "owner changed",
        retryable: false
      })
    );
    await write;
  });
  expect(result.current.error).toBe("owner changed");
  expect(result.current.projectPromptPolicy).toEqual({ includeGlobalPrompt: true });
});

it("accepts an independent policy when graph loading fails and clears only graph diagnostics on retry", async () => {
  const { result, api } = await mountOwnedSession();
  vi.mocked(api.getDesktopProjectSnapshot).mockResolvedValueOnce({
    ...failedSnapshot(["graph", "layout"]),
    graph: null,
    projectPromptPolicy: { includeGlobalPrompt: false }
  });
  await act(async () => {
    await result.current.refreshProjectDerivedState({ includePrompt: true, includeLayout: true });
  });
  expect(result.current.graph).toBeNull();
  expect(result.current.projectPromptPolicy).toEqual({ includeGlobalPrompt: false });
  expect(result.current.projectDiagnostics.map((item) => item.path)).toEqual(["graph", "layout"]);
  vi.mocked(api.getGraphViewModel).mockResolvedValueOnce(graph);
  await act(async () => {
    await result.current.refreshGraph();
  });
  expect(result.current.graph).toBe(graph);
  expect(result.current.projectPromptPolicy).toEqual({ includeGlobalPrompt: false });
  expect(result.current.projectDiagnostics.map((item) => item.path)).toEqual(["layout"]);
});

it("keeps a newer manual refresh pending until its own result arrives", async () => {
  const { result, api } = await mountOwnedSession();
  const earlier = deferred<(typeof project)[]>(),
    later = deferred<(typeof project)[]>();
  vi.mocked(api.listProjects)
    .mockReturnValueOnce(earlier.promise)
    .mockReturnValueOnce(later.promise);
  let first!: Promise<unknown>, second!: Promise<unknown>;
  act(() => {
    first = result.current.refreshProjects();
    second = result.current.refreshProjects();
  });
  await act(async () => {
    earlier.reject(new Error("earlier"));
    await first;
  });
  expect(result.current.projectRefreshing).toBe(true);
  expect(result.current.error).toBeNull();
  await act(async () => {
    later.resolve([project]);
    await second;
  });
  expect(result.current.projectRefreshing).toBe(false);
  expect(result.current.error).toBeNull();
});

describe("settings prompt error ownership", () => {
  it.each([
    "policy",
    "refresh"
  ] as const)("preserves a newer %s error while an earlier save rejects and can be retried", async (source) => {
    const h = await harness();
    const held = deferred<string>();
    vi.mocked(h.bridge.updateProjectPrompt).mockReturnValueOnce(held.promise);
    fireEvent.change(textbox("Project"), { target: { value: "unsaved draft" } });
    await act(async () => save("Project"));
    expect(h.bridge.updateProjectPrompt).toHaveBeenCalledTimes(1);
    const message = `new ${source}`;
    if (source === "policy") {
      vi.mocked(h.bridge.updateProjectPromptPolicy).mockRejectedValueOnce(new Error(message));
      await act(async () => {
        fireEvent.click(screen.getByRole("switch", { name: "Inherit global prompt" }));
      });
    } else {
      vi.mocked(h.bridge.listProjects).mockRejectedValueOnce(new Error(message));
      await act(async () => {
        await h.current.refreshProjects();
      });
    }
    expect(h.error).toBe(message);
    await act(async () => held.reject(new Error("old save")));
    expect(h.error).toBe(message);
    expect(h.setError).not.toHaveBeenCalledWith("old save");
    expect(textbox("Project")).toHaveProperty("value", "unsaved draft");
    await act(async () => save("Project"));
    expect(h.bridge.updateProjectPrompt).toHaveBeenCalledTimes(2);
    expect(h.promptFiles.get(project.rootPath)).toBe("unsaved draft");
  });

  it.each([
    "Project",
    "Global"
  ] as const)("publishes a current %s save failure once and keeps the draft", async (kind) => {
    const h = await harness();
    const failure = new Error("cannot save");
    if (kind === "Project") vi.mocked(h.bridge.updateProjectPrompt).mockRejectedValueOnce(failure);
    else vi.mocked(h.bridge.updateGlobalPrompt).mockRejectedValueOnce(failure);
    fireEvent.change(textbox(kind), { target: { value: "retry later" } });
    await act(async () => save(kind));
    expect(h.error).toBe(failure.message);
    expect(h.setError).toHaveBeenCalledExactlyOnceWith(failure.message);
    expect(textbox(kind)).toHaveProperty("value", "retry later");
  });

  it("keeps a rejected save observable to direct callers", async () => {
    const h = await harness();
    vi.mocked(h.bridge.updateProjectPrompt).mockRejectedValueOnce(new Error("rejected"));
    await act(async () => {
      await expect(h.current.updateProjectPrompt("draft")).rejects.toThrow("rejected");
    });
    expect(h.error).toBe("rejected");
  });
});

describe("foreground prompt failure order", testPromptErrorOrder);
