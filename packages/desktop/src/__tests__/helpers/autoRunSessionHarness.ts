import { act, renderHook } from "@testing-library/react";
import type { DesktopBridgeApi } from "@planweave-ai/runtime";
import { vi } from "vitest";
import { createDesktopBridgeMock } from "../desktopBridgeMock";
import { project, projectSnapshot } from "./desktopProjectFixtures";
import { autoRunState } from "./autoRunControlHarness";
import { createTranslator } from "../../renderer/i18n";

export async function sessionHarness() {
  const bridge = createDesktopBridgeMock({
    listProjects: vi.fn().mockResolvedValue([]),
    getDesktopProjectSnapshot: vi.fn().mockResolvedValue(projectSnapshot()),
    getLatestAutoRunSummaryWithDiagnostics: vi.fn<
      DesktopBridgeApi["getLatestAutoRunSummaryWithDiagnostics"]
    >(async (ref) => ({
      state: autoRunState({
        projectRoot: ref.projectRoot,
        canvasId: ref.canvasId ?? null,
        runId: `RUN-${ref.projectRoot}-${ref.canvasId}`
      }),
      diagnostics: [{ code: `diag-${ref.canvasId}`, message: "Current" }]
    }))
  });
  vi.stubGlobal("planweave", bridge);
  vi.resetModules();
  const { useDesktopProject } = await import("../../renderer/hooks/useDesktopProject");
  const { useDesktopProjectSession } = await import(
    "../../renderer/hooks/useDesktopProjectSession"
  );
  const setError = vi.fn();
  const { result, unmount } = renderHook(() => {
    const projectState = useDesktopProject({
      planweaveHome: "",
      autoSelectInitialProject: false,
      setError,
      t: createTranslator("en"),
      updateSettings: vi.fn()
    });
    return useDesktopProjectSession({
      captureErrorClear: () => vi.fn(),
      projectState,
      language: "en",
      setError,
      clearSelectedBlockRecords: vi.fn(),
      selectBlock: vi.fn(),
      setActiveView: vi.fn(),
      setBlockInspectorOpen: vi.fn(),
      setSelectedBlock: vi.fn(),
      setSelectedRunRecord: vi.fn()
    });
  });
  await act(async () => {
    await result.current.openProject(project, "canvas-main", { recordCanvasSelection: false });
  });
  return { bridge, result, setError, unmount };
}
