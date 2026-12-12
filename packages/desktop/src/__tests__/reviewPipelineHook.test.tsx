/* @vitest-environment jsdom */

import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type {
  DesktopGraphViewModel,
  DesktopReviewPipeline,
  DesktopReviewPipelineStepInput
} from "@planweave-ai/runtime";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopBridgeMock } from "./desktopBridgeMock";
import { project } from "./helpers/desktopProjectFixtures";
import { graph, reviewPipeline } from "./helpers/graphFixtures";
import { cleanupRendererTestEnvironment } from "./helpers/rendererTestEnvironment";

afterEach(cleanupRendererTestEnvironment);

describe("desktop renderer hook interfaces", () => {
  it("keeps focus while editing a later review hook argument", async () => {
    const [{ ReviewPipelineView }, { createTranslator }] = await Promise.all([
      import("../renderer/views/ReviewPipelineView"),
      import("../renderer/i18n")
    ]);

    function ReviewPipelineHarness() {
      const [draft, setDraft] = useState<DesktopReviewPipelineStepInput[]>([
        {
          ...reviewPipeline.steps[0],
          hook: {
            id: "review-hook",
            type: "executable",
            command: "node",
            args: ["--message", "initial"],
            executionPolicy: "trusted-local"
          }
        }
      ]);
      return (
        <ReviewPipelineView
          addReviewStep={vi.fn()}
          graph={graph}
          moveReviewStep={vi.fn()}
          removeReviewStep={vi.fn()}
          reloadReviewPipelineDraft={vi.fn()}
          reviewConflict={false}
          reviewSaving={false}
          reviewDefaultCyclesDraft={1}
          reviewDraft={draft}
          reviewPipeline={reviewPipeline}
          reviewTaskId="T-ALPHA"
          saveReviewPipeline={vi.fn().mockResolvedValue(undefined)}
          setReviewDefaultCyclesDraft={vi.fn()}
          setReviewTaskId={vi.fn()}
          t={createTranslator("en")}
          updateReviewStep={(index, patch) =>
            setDraft((current) =>
              current.map((step, currentIndex) =>
                currentIndex === index ? { ...step, ...patch } : step
              )
            )
          }
        />
      );
    }

    render(<ReviewPipelineHarness />);
    const secondArgument = screen.getByLabelText("Hook arg 2");
    secondArgument.focus();
    fireEvent.change(secondArgument, { target: { value: "edited" } });

    const editedArgument = screen.getByLabelText("Hook arg 2") as HTMLInputElement;
    expect(editedArgument.value).toBe("edited");
    expect(document.activeElement).toBe(editedArgument);
  });

  it("shows a conflict, disables saving and exposes an explicit reload action", async () => {
    const [{ ReviewPipelineView }, { createTranslator }] = await Promise.all([
      import("../renderer/views/ReviewPipelineView"),
      import("../renderer/i18n")
    ]);
    const reload = vi.fn();
    const save = vi.fn().mockResolvedValue(undefined);
    render(
      <ReviewPipelineView
        addReviewStep={vi.fn()}
        graph={graph}
        moveReviewStep={vi.fn()}
        removeReviewStep={vi.fn()}
        reloadReviewPipelineDraft={reload}
        reviewConflict={true}
        reviewSaving={false}
        reviewDefaultCyclesDraft={7}
        reviewDraft={reviewPipeline.steps}
        reviewPipeline={reviewPipeline}
        reviewTaskId="T-ALPHA"
        saveReviewPipeline={save}
        setReviewDefaultCyclesDraft={vi.fn()}
        setReviewTaskId={vi.fn()}
        t={createTranslator("en")}
        updateReviewStep={vi.fn()}
      />
    );
    expect(screen.getByRole("alert").textContent).toContain("Your edits are preserved");
    const saveButton = screen.getByRole("button", { name: "Save Review Pipeline" });
    expect(saveButton).toHaveProperty("disabled", true);
    fireEvent.click(saveButton);
    expect(save).not.toHaveBeenCalled();
    const reloadButton = screen.getByRole("button", { name: "Reload latest configuration" });
    reloadButton.focus();
    expect(document.activeElement).toBe(reloadButton);
    fireEvent.click(reloadButton);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads the current Desktop Project Session after saving a review pipeline", async () => {
    const bridge = createDesktopBridgeMock({
      getLatestAutoRunSummary: vi.fn().mockResolvedValue(null),
      getReviewPipeline: vi.fn().mockResolvedValue(reviewPipeline),
      updateReviewPipeline: vi.fn().mockResolvedValue({ ok: true, diagnostics: [] })
    });
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
    const [{ useReviewPipeline }, { createTranslator }] = await Promise.all([
      import("../renderer/hooks/useReviewPipeline"),
      import("../renderer/i18n")
    ]);

    const reloadCurrentCanvas = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() =>
      useReviewPipeline({
        graph,
        reloadCurrentCanvas,
        selectedCanvasId: "canvas-main",
        selectedProject: project,
        setError: vi.fn(),
        t: createTranslator("en")
      })
    );

    await waitFor(() => expect(result.current.reviewPipeline).toEqual(reviewPipeline));

    await act(async () => {
      await result.current.saveReviewPipeline();
    });

    expect(bridge.updateReviewPipeline).toHaveBeenCalledWith(
      {
        expectedIdentity: projectInstanceIdentity(project),
        projectRoot: project.rootPath,
        canvasId: "canvas-main"
      },
      "T-ALPHA",
      {
        packageDefaults: {
          maxFeedbackCycles: 1,
          completionPolicy: "strict"
        },
        steps: reviewPipeline.steps
      }
    );
    expect(reloadCurrentCanvas).toHaveBeenCalled();
  });

  it("normalizes review pipeline draft values before saving", async () => {
    const reviewHook = {
      id: "review-hook",
      type: "executable" as const,
      command: "node",
      args: ["--message", "hello world", ""],
      executionPolicy: "trusted-local" as const
    };
    const pipelineWithHook: DesktopReviewPipeline = {
      ...reviewPipeline,
      packageDefaults: {
        maxFeedbackCycles: 2,
        completionPolicy: "strict"
      },
      steps: [
        {
          ...reviewPipeline.steps[0],
          maxFeedbackCycles: 2,
          hook: reviewHook
        }
      ]
    };
    const updateReviewPipeline = vi.fn().mockResolvedValue({ ok: true, diagnostics: [] });
    const bridge = createDesktopBridgeMock({
      getLatestAutoRunSummary: vi.fn().mockResolvedValue(null),
      getReviewPipeline: vi.fn().mockResolvedValue(pipelineWithHook),
      updateReviewPipeline
    });
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
    const [{ useReviewPipeline }, { createTranslator }] = await Promise.all([
      import("../renderer/hooks/useReviewPipeline"),
      import("../renderer/i18n")
    ]);

    const { result } = renderHook(() =>
      useReviewPipeline({
        graph,
        reloadCurrentCanvas: vi.fn().mockResolvedValue(undefined),
        selectedCanvasId: "canvas-main",
        selectedProject: project,
        setError: vi.fn(),
        t: createTranslator("en")
      })
    );

    await waitFor(() => expect(result.current.reviewPipeline).toEqual(pipelineWithHook));

    act(() => {
      result.current.setReviewDefaultCyclesDraft(Number.NaN);
      result.current.updateReviewStep(0, {
        maxFeedbackCycles: -3,
        hook: reviewHook
      });
    });

    await act(async () => {
      await result.current.saveReviewPipeline();
    });

    expect(updateReviewPipeline).toHaveBeenCalledWith(
      {
        expectedIdentity: projectInstanceIdentity(project),
        projectRoot: project.rootPath,
        canvasId: "canvas-main"
      },
      "T-ALPHA",
      {
        packageDefaults: {
          maxFeedbackCycles: 0,
          completionPolicy: "strict"
        },
        steps: [
          {
            ...pipelineWithHook.steps[0],
            maxFeedbackCycles: 0,
            hook: {
              ...reviewHook,
              args: ["--message", "hello world"]
            }
          }
        ]
      }
    );
  });

  it("normalizes non-finite review pipeline numbers to non-negative integers", async () => {
    const { normalizeNonNegativeInteger } = await import("../renderer/hooks/reviewPipelineDraft");

    expect(normalizeNonNegativeInteger(Number.NaN)).toBe(0);
    expect(normalizeNonNegativeInteger(Number.POSITIVE_INFINITY)).toBe(0);
    expect(normalizeNonNegativeInteger(-1)).toBe(0);
    expect(normalizeNonNegativeInteger(3.9)).toBe(3);
  });

  it("resets the review pipeline task when the graph changes to a canvas without the previous task", async () => {
    const getReviewPipeline = vi.fn((_canvas, taskId: string) =>
      Promise.resolve({
        ...reviewPipeline,
        taskId,
        taskTitle: `${taskId} title`
      })
    );
    const bridge = createDesktopBridgeMock({
      getReviewPipeline
    });
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
    const [{ useReviewPipeline }, { createTranslator }] = await Promise.all([
      import("../renderer/hooks/useReviewPipeline"),
      import("../renderer/i18n")
    ]);
    const nextGraph: DesktopGraphViewModel = {
      ...graph,
      tasks: [
        {
          ...graph.tasks[0],
          taskId: "T-GAMMA",
          title: "Gamma task"
        }
      ]
    };

    const { result, rerender } = renderHook(
      ({ graphValue, canvasId }: { graphValue: DesktopGraphViewModel; canvasId: string }) =>
        useReviewPipeline({
          graph: graphValue,
          reloadCurrentCanvas: vi.fn().mockResolvedValue(undefined),
          selectedCanvasId: canvasId,
          selectedProject: project,
          setError: vi.fn(),
          t: createTranslator("en")
        }),
      {
        initialProps: {
          graphValue: graph,
          canvasId: "canvas-main"
        }
      }
    );

    await waitFor(() =>
      expect(getReviewPipeline).toHaveBeenCalledWith(
        { projectRoot: project.rootPath, canvasId: "canvas-main" },
        "T-ALPHA"
      )
    );

    rerender({
      graphValue: nextGraph,
      canvasId: "canvas-alt"
    });

    await waitFor(() => expect(result.current.reviewTaskId).toBe("T-GAMMA"));
    await waitFor(() =>
      expect(getReviewPipeline).toHaveBeenCalledWith(
        { projectRoot: project.rootPath, canvasId: "canvas-alt" },
        "T-GAMMA"
      )
    );
    expect(getReviewPipeline).not.toHaveBeenCalledWith(
      { projectRoot: project.rootPath, canvasId: "canvas-alt" },
      "T-ALPHA"
    );
  });

  it("does not query a new canvas with a task from the graph that is still loading", async () => {
    const getReviewPipeline = vi.fn((_canvas, taskId: string) =>
      Promise.resolve({ ...reviewPipeline, taskId, taskTitle: `${taskId} title` })
    );
    const bridge = createDesktopBridgeMock({ getReviewPipeline });
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
    const [{ useReviewPipeline }, { createTranslator }] = await Promise.all([
      import("../renderer/hooks/useReviewPipeline"),
      import("../renderer/i18n")
    ]);
    const nextGraph: DesktopGraphViewModel = {
      ...graph,
      tasks: [{ ...graph.tasks[0], taskId: "T-GAMMA", title: "Gamma task" }]
    };
    const reloadCurrentCanvas = vi.fn().mockResolvedValue(undefined);
    const setError = vi.fn();
    const { rerender } = renderHook(
      ({ graphValue, canvasId, projectLoading }) =>
        useReviewPipeline({
          graph: graphValue,
          projectLoading,
          reloadCurrentCanvas,
          selectedCanvasId: canvasId,
          selectedProject: project,
          setError,
          t: createTranslator("en")
        }),
      {
        initialProps: { graphValue: graph, canvasId: "canvas-main", projectLoading: false }
      }
    );

    await waitFor(() => expect(getReviewPipeline).toHaveBeenCalled());
    getReviewPipeline.mockClear();
    rerender({ graphValue: graph, canvasId: "canvas-alt", projectLoading: true });
    await act(async () => undefined);
    expect(getReviewPipeline).not.toHaveBeenCalledWith(
      { projectRoot: project.rootPath, canvasId: "canvas-alt" },
      "T-ALPHA"
    );

    rerender({ graphValue: nextGraph, canvasId: "canvas-alt", projectLoading: false });
    await waitFor(() =>
      expect(getReviewPipeline).toHaveBeenCalledWith(
        { projectRoot: project.rootPath, canvasId: "canvas-alt" },
        "T-GAMMA"
      )
    );
  });

  it("clears stale review task selection when the selected task was deleted before the graph refreshes", async () => {
    let rejectReviewPipeline: (error: Error) => void = () => undefined;
    const getReviewPipeline = vi.fn(
      () =>
        new Promise<DesktopReviewPipeline>((_, reject) => {
          rejectReviewPipeline = reject;
        })
    );
    const bridge = createDesktopBridgeMock({
      getReviewPipeline
    });
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
    const [{ useReviewPipeline }, { createTranslator }] = await Promise.all([
      import("../renderer/hooks/useReviewPipeline"),
      import("../renderer/i18n")
    ]);
    const setError = vi.fn();
    const { result } = renderHook(() =>
      useReviewPipeline({
        graph,
        reloadCurrentCanvas: vi.fn().mockResolvedValue(undefined),
        selectedCanvasId: "canvas-main",
        selectedProject: project,
        setError,
        t: createTranslator("en")
      })
    );

    await waitFor(() =>
      expect(getReviewPipeline).toHaveBeenCalledWith(
        { projectRoot: project.rootPath, canvasId: "canvas-main" },
        "T-ALPHA"
      )
    );

    await act(async () => {
      rejectReviewPipeline(
        new Error(
          "Error invoking remote method 'planweave:getReviewPipeline': Error: Task 'T-ALPHA' does not exist."
        )
      );
    });

    await waitFor(() => expect(result.current.reviewTaskId).toBeNull());
    expect(result.current.reviewPipeline).toBeNull();
    expect(setError).not.toHaveBeenCalled();
  });

  it("retries a transient manifest gap while authoritative content is atomically replaced", async () => {
    const getReviewPipeline = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'planweave:getReviewPipeline': Error: ENOENT: no such file or directory, open 'C:\\Users\\test-user\\.planweave\\projects\\shared\\canvases\\default\\package\\manifest.json'"
        )
      )
      .mockResolvedValue(reviewPipeline);
    const bridge = createDesktopBridgeMock({ getReviewPipeline });
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
    const [{ useReviewPipeline }, { createTranslator }] = await Promise.all([
      import("../renderer/hooks/useReviewPipeline"),
      import("../renderer/i18n")
    ]);
    const setError = vi.fn();

    const { result } = renderHook(() =>
      useReviewPipeline({
        graph,
        reloadCurrentCanvas: vi.fn().mockResolvedValue(undefined),
        selectedCanvasId: "canvas-main",
        selectedProject: project,
        setError,
        t: createTranslator("en")
      })
    );

    await waitFor(() => expect(result.current.reviewPipeline).toEqual(reviewPipeline));
    expect(getReviewPipeline).toHaveBeenCalledTimes(2);
    expect(setError).not.toHaveBeenCalled();
  });
});
