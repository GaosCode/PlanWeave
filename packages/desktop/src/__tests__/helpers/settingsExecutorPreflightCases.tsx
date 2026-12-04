import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DesktopGraphViewModel, ExecutorPreflightResult } from "@planweave-ai/runtime";
import { expect, it, vi, type Mock } from "vitest";
import { SettingsAgentsSection } from "../../renderer/settings/SettingsAgentsSection";
import { defaultDesktopSettings } from "../../renderer/settings";
import { createTranslator } from "../../renderer/i18n";
import { deferred } from "./desktopProjectFixtures";

const t = createTranslator("en");

export function installSelectDomStubs() {
  Object.defineProperty(window.HTMLElement.prototype, "hasPointerCapture", {
    configurable: true,
    value: vi.fn(() => false)
  });
  Object.defineProperty(window.HTMLElement.prototype, "setPointerCapture", {
    configurable: true,
    value: vi.fn()
  });
  Object.defineProperty(window.HTMLElement.prototype, "releasePointerCapture", {
    configurable: true,
    value: vi.fn()
  });
  Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn()
  });
}

export function registerSettingsExecutorPreflightCases(
  testExecutorProfile: Mock,
  canvasRef: { projectRoot: string; canvasId: string },
  graph: DesktopGraphViewModel,
  preflightResult: ExecutorPreflightResult
) {
  it("runs selected graph executor preflight from settings and renders the full check list", async () => {
    testExecutorProfile.mockResolvedValue(preflightResult);

    render(
      <SettingsAgentsSection
        agentDetectionRefreshing={false}
        agents={[]}
        canvasRef={canvasRef}
        graph={graph}
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        settings={defaultDesktopSettings}
        t={t}
        updateSettings={vi.fn()}
      />
    );

    await userEvent.click(screen.getByTestId("settings-run-executor-preflight"));

    expect(testExecutorProfile).toHaveBeenCalledWith(canvasRef, "codex");
    expect(await screen.findByTestId("executor-preflight-checks")).toHaveTextContent(
      "profile_exists"
    );
    expect(screen.getByTestId("executor-preflight-checks")).toHaveTextContent("command_started");
    expect(screen.getAllByText(/Command 'codex' could not be started/).length).toBeGreaterThan(0);
  });

  it.each([
    "host",
    "transport",
    "graph version",
    "package fingerprint"
  ] as const)("isolates and restores the manual preflight when the %s changes", async (setting) => {
    testExecutorProfile
      .mockResolvedValueOnce({ ...preflightResult, message: "original config" })
      .mockResolvedValueOnce({ ...preflightResult, message: "changed config" });
    const props = {
      agentDetectionRefreshing: false,
      agents: [],
      canvasRef,
      graph,
      refreshAgentDetections: vi.fn(),
      t,
      updateSettings: vi.fn(),
      settings: defaultDesktopSettings
    };
    const page = (changed: boolean) => {
      const nextGraph = { ...graph };
      const execution = { ...defaultDesktopSettings.execution };
      if (changed) {
        if (setting === "host") execution.agentHost = { kind: "wsl", distribution: "Ubuntu" };
        if (setting === "transport") execution.agentTransport = "cli";
        if (setting === "graph version") nextGraph.graphVersion = "next-graph";
        if (setting === "package fingerprint") nextGraph.packageFingerprint = "next-package";
      }
      return (
        <SettingsAgentsSection
          {...props}
          graph={nextGraph}
          settings={{ ...props.settings, execution }}
        />
      );
    };
    const { rerender } = render(page(false));
    const run = () => userEvent.click(screen.getByTestId("settings-run-executor-preflight"));
    await run();
    expect(await screen.findByText(/codex: original config/)).toBeInTheDocument();
    rerender(page(true));
    expect(screen.queryByText(/original config/)).not.toBeInTheDocument();
    expect(testExecutorProfile).toHaveBeenCalledTimes(1);
    await run();
    expect(await screen.findByText(/codex: changed config/)).toBeInTheDocument();
    rerender(page(false));
    expect(screen.getByText(/codex: original config/)).toBeInTheDocument();
    expect(testExecutorProfile).toHaveBeenCalledTimes(2);
  });

  it("ignores stale executor preflight responses after the selected graph executor changes", async () => {
    const codex = deferred<ExecutorPreflightResult>();
    const opencode = deferred<ExecutorPreflightResult>();
    testExecutorProfile.mockImplementation((_ref: unknown, executorName: unknown) =>
      executorName === "codex" ? codex.promise : opencode.promise
    );

    const { rerender } = render(
      <SettingsAgentsSection
        agentDetectionRefreshing={false}
        agents={[]}
        canvasRef={canvasRef}
        graph={graph}
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        settings={defaultDesktopSettings}
        t={t}
        updateSettings={vi.fn()}
      />
    );

    await userEvent.click(screen.getByTestId("settings-run-executor-preflight"));
    rerender(
      <SettingsAgentsSection
        agentDetectionRefreshing={false}
        agents={[]}
        canvasRef={canvasRef}
        graph={{
          ...graph,
          executorOptions: ["opencode"],
          graphVersion: "pgv-next",
          packageFingerprint: "pkg-next"
        }}
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        settings={defaultDesktopSettings}
        t={t}
        updateSettings={vi.fn()}
      />
    );
    codex.resolve({
      ...preflightResult,
      name: "codex",
      ok: true,
      message: "stale codex preflight passed",
      checks: []
    });
    await act(async () => {
      await codex.promise;
    });

    expect(screen.queryByText(/stale codex preflight passed/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId("settings-run-executor-preflight"));
    opencode.resolve({
      ...preflightResult,
      name: "opencode",
      ok: true,
      message: "opencode preflight passed",
      checks: []
    });
    await act(async () => {
      await opencode.promise;
    });

    expect(screen.getByText(/opencode preflight passed/)).toBeInTheDocument();
  });

  function renderExecutorPair() {
    installSelectDomStubs();
    return render(
      <SettingsAgentsSection
        agentDetectionRefreshing={false}
        agents={[]}
        canvasRef={canvasRef}
        graph={{ ...graph, executorOptions: ["codex", "opencode"] }}
        refreshAgentDetections={vi.fn()}
        settings={defaultDesktopSettings}
        t={t}
        updateSettings={vi.fn()}
      />
    );
  }

  const result = (name: string, message: string, ok: boolean): ExecutorPreflightResult => ({
    ...preflightResult,
    name,
    ok,
    message,
    checks: []
  });

  async function selectExecutor(name: string) {
    await userEvent.click(screen.getByRole("combobox", { name: "Executor profile" }));
    await userEvent.click(screen.getByRole("option", { name, exact: true }));
  }

  const button = () => screen.getByTestId("settings-run-executor-preflight");

  it.each([
    "passed",
    "failed",
    "rejected"
  ] as const)("publishes the pending %s preflight on returning to its executor without requesting it again", async (outcome) => {
    const first = deferred<ExecutorPreflightResult>();
    const other = deferred<ExecutorPreflightResult>();
    testExecutorProfile.mockReturnValueOnce(first.promise).mockReturnValueOnce(other.promise);
    renderExecutorPair();
    await userEvent.click(button());
    expect(button()).toBeDisabled();
    await selectExecutor("opencode");
    await userEvent.click(button());
    await selectExecutor("codex");
    await act(async () => {
      if (outcome === "rejected") first.reject(new Error("A transport interrupted"));
      else first.resolve(result("codex", "returned A", outcome === "passed"));
    });
    expect(button()).toBeEnabled();
    const current = outcome === "rejected" ? /A transport interrupted/ : /codex: returned A/;
    expect(screen.getByText(current)).toBeInTheDocument();
    if (outcome !== "rejected")
      expect(screen.getByTestId("settings-executor-preflight")).toHaveTextContent(
        outcome === "passed" ? "Preflight passed" : "Preflight failed"
      );
    await act(async () => {
      other.resolve(result("opencode", "independent B", true));
    });
    expect(screen.getByText(current)).toBeInTheDocument();
    expect(screen.queryByText(/independent B/)).not.toBeInTheDocument();
    await selectExecutor("opencode");
    expect(screen.getByText(/opencode: independent B/)).toBeInTheDocument();
    await selectExecutor("codex");
    if (outcome === "rejected") expect(screen.queryByText(current)).not.toBeInTheDocument();
    else expect(screen.getByText(current)).toBeInTheDocument();
    expect(testExecutorProfile.mock.calls).toEqual([
      [canvasRef, "codex"],
      [canvasRef, "opencode"]
    ]);
  });

  it("keeps an unmounted preflight out of the next settings panel for the same executor", async () => {
    const previous = deferred<ExecutorPreflightResult>();
    const current = deferred<ExecutorPreflightResult>();
    testExecutorProfile.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
    const firstPanel = renderExecutorPair();
    await userEvent.click(button());
    firstPanel.unmount();
    renderExecutorPair();
    await userEvent.click(button());
    await act(async () => {
      previous.resolve({ ...preflightResult, message: "previous panel" });
    });
    expect(screen.queryByText(/previous panel/)).not.toBeInTheDocument();
    expect(button()).toBeDisabled();
    await act(async () => {
      current.resolve({ ...preflightResult, message: "current panel" });
    });
    expect(screen.getByText(/codex: current panel/)).toBeInTheDocument();
    expect(button()).toBeEnabled();
  });

  it.each([
    { older: "failed", newer: "passed" },
    { older: "passed", newer: "failed" },
    { older: "rejected", newer: "passed" },
    { older: "passed", newer: "rejected" }
  ] as const)("keeps independent executor caches when A1 is $older after A2 is $newer", async ({
    older,
    newer
  }) => {
    const first = deferred<ExecutorPreflightResult>();
    const other = deferred<ExecutorPreflightResult>();
    const last = deferred<ExecutorPreflightResult>();
    testExecutorProfile
      .mockResolvedValueOnce(result("codex", "previous A", true))
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(other.promise)
      .mockReturnValueOnce(last.promise);
    renderExecutorPair();
    expect(testExecutorProfile).not.toHaveBeenCalled();
    await userEvent.click(button());
    expect(await screen.findByText(/codex: previous A/)).toBeInTheDocument();
    await userEvent.click(button());
    expect(button()).toBeDisabled();
    await selectExecutor("opencode");
    expect(button()).toBeEnabled();
    await userEvent.click(button());
    await selectExecutor("codex");
    expect(button()).toBeEnabled();
    await userEvent.click(button());
    expect(button()).toBeDisabled();
    await act(async () => {
      other.resolve(result("opencode", "independent B", true));
    });
    expect(button()).toBeDisabled();
    expect(screen.queryByText(/independent B/)).not.toBeInTheDocument();
    await act(async () => {
      if (newer === "rejected") last.reject(new Error("current IPC error"));
      else last.resolve(result("codex", "current A", newer === "passed"));
    });
    expect(button()).toBeEnabled();
    expect(
      screen.getByText(newer === "rejected" ? "current IPC error" : /codex: current A/)
    ).toBeInTheDocument();
    if (newer !== "rejected")
      expect(screen.getByTestId("settings-executor-preflight")).toHaveTextContent(
        newer === "passed" ? "Preflight passed" : "Preflight failed"
      );
    await act(async () => {
      if (older === "rejected") first.reject(new Error("obsolete IPC error"));
      else first.resolve(result("codex", "obsolete A", older === "passed"));
    });
    expect(screen.queryByText(/obsolete/)).not.toBeInTheDocument();
    await selectExecutor("opencode");
    expect(screen.getByText(/opencode: independent B/)).toBeInTheDocument();
    await selectExecutor("codex");
    expect(screen.queryByText(/obsolete|current IPC error|independent B/)).not.toBeInTheDocument();
    expect(
      screen.getByText(newer === "rejected" ? /codex: previous A/ : /codex: current A/)
    ).toBeInTheDocument();
    expect(testExecutorProfile.mock.calls).toEqual([
      [canvasRef, "codex"],
      [canvasRef, "codex"],
      [canvasRef, "opencode"],
      [canvasRef, "codex"]
    ]);
  });
}
