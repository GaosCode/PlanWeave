import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createTranslator } from "../../renderer/i18n";
import { createDesktopBridgeMock } from "../desktopBridgeMock";
import { project, projectSnapshot } from "./desktopProjectFixtures";
import { graph } from "./graphFixtures";

export function desktopSelectionLifecycle() {
  it("retires exact selection receipts on instance, canvas, project and Home transitions", async () => {
    vi.resetModules();
    const { useDesktopProject } = await import("../../renderer/hooks/useDesktopProject");
    const { result, rerender, unmount } = renderHook(
      (home: string) =>
        useDesktopProject({
          planweaveHome: home,
          settingsHydrated: false,
          setError: vi.fn(),
          t: createTranslator("en"),
          updateSettings: vi.fn()
        }),
      { initialProps: "a" }
    );
    const a = { ...project, workspaceDirectoryIdentity: { dev: 1, ino: 1, birthtimeMs: 1 } };
    const copy = { ...project, workspaceDirectoryIdentity: { dev: 1, ino: 2, birthtimeMs: 1 } };
    const b = { ...project, projectId: "b", rootPath: "/b", workspaceRoot: "/b" };
    const steps = [
      {
        run: () => result.current.beginProjectSelection(a, "one").finishLoading(),
        owner: a,
        canvas: "one"
      },
      {
        run: () => result.current.setSelectedProject({ ...a, name: "one more name" }),
        owner: a,
        canvas: "one",
        same: true
      },
      { run: () => result.current.setSelectedProject(copy), owner: copy, canvas: "one" },
      { run: () => result.current.setSelectedCanvasId("two"), owner: copy, canvas: "two" },
      { run: () => result.current.acceptEmptyProject(copy), owner: copy, canvas: null },
      {
        run: () => result.current.beginProjectSelection(b, "one").finishLoading(),
        owner: b,
        canvas: "one"
      },
      {
        run: () => result.current.beginProjectSelection(a, "one").finishLoading(),
        owner: a,
        canvas: "one"
      },
      {
        run: () => {
          result.current.setSelectedProject(null);
          result.current.setSelectedCanvasId(null);
        },
        owner: null,
        canvas: null
      },
      { run: () => rerender("b"), owner: null, canvas: null }
    ];
    const retirements = [];
    let prior = result.current.captureProjectSelection();
    for (const { run, owner, canvas, same } of steps) {
      act(() => {
        run();
      });
      const next = result.current.captureProjectSelection();
      expect(next.isCurrent()).toBe(true);
      expect(prior.isCurrent()).toBe(Boolean(same));
      if (!same) {
        expect(next.selection.generation).toBeGreaterThan(prior.selection.generation);
        retirements.push(prior);
      } else expect(next.selection).toBe(prior.selection);
      expect(next.selection.canvasId).toBe(canvas);
      expect(next.selection.project?.projectId).toBe(owner?.projectId);
      expect(next.selection.project?.workspaceDirectoryIdentity).toEqual(
        owner?.workspaceDirectoryIdentity
      );
      if (owner) expect(next.selection.project).not.toHaveProperty("taskCanvases");
      expect(retirements.every((receipt) => !receipt.isCurrent())).toBe(true);
      prior = next;
    }
    expect(prior.selection.home).toBe("b");
    unmount();
    expect(prior.isCurrent()).toBe(false);
  });

  it("keeps an active load and its receipts when a candidate folder is cancelled", async () => {
    vi.stubGlobal(
      "planweave",
      createDesktopBridgeMock({ chooseProjectFolder: vi.fn().mockResolvedValue(null) })
    );
    vi.resetModules();
    const { useDesktopProject } = await import("../../renderer/hooks/useDesktopProject");
    const { result } = renderHook(() =>
      useDesktopProject({
        planweaveHome: "a",
        settingsHydrated: false,
        setError: vi.fn(),
        t: createTranslator("en"),
        updateSettings: vi.fn()
      })
    );
    const begin = () => result.current.beginProjectSelection(project, project.activeCanvasId);
    let load!: ReturnType<typeof begin>;
    act(() => {
      load = begin();
    });
    await act(async () => {
      expect(await result.current.handleOpenProject()).toBe(false);
    });
    expect(load.isCurrent()).toBe(true);
    act(() => result.current.setSelectedCanvasId("other"));
    expect(load.isCurrent()).toBe(false);
    expect(result.current.projectLoading).toBe(false);
    let next!: ReturnType<typeof begin>;
    act(() => {
      next = begin();
    });
    act(() => load.finishLoading());
    expect(result.current.projectLoading).toBe(true);
    act(() => next.finishLoading());
    expect(result.current.projectLoading).toBe(false);
  });

  it("exposes no earlier project or writable prompt on the first render of a new Home", async () => {
    vi.stubGlobal(
      "planweave",
      createDesktopBridgeMock({
        readProjectPrompt: vi.fn().mockResolvedValue("private"),
        getDesktopProjectSnapshot: vi
          .fn()
          .mockResolvedValue(projectSnapshot({ graph, projectPromptMarkdown: "private" }))
      })
    );
    vi.resetModules();
    const { useDesktopProject } = await import("../../renderer/hooks/useDesktopProject");
    const frames: ReturnType<typeof useDesktopProject>[] = [];
    const { result, rerender } = renderHook(
      (home: string) => {
        const frame = useDesktopProject({
          planweaveHome: home,
          settingsHydrated: false,
          setError: vi.fn(),
          t: createTranslator("en"),
          updateSettings: vi.fn()
        });
        frames.push(frame);
        return frame;
      },
      { initialProps: "a" }
    );
    await act(async () => {
      await result.current.loadProject(project);
    });
    expect(result.current.projectPromptMarkdown).toBe("private");
    const old = result.current.captureProjectSelection();
    frames.length = 0;
    rerender("b");
    expect(old.isCurrent()).toBe(false);
    expect(frames[0].selectedProject).toBeNull();
    expect(frames[0].graph).toBeNull();
    expect(frames[0].projectPromptMarkdown).toBeNull();
    expect(frames[0].projectPromptSaveReady).toBe(false);
  });
}
