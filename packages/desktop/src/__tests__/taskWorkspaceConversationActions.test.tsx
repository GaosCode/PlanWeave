/* @vitest-environment jsdom */

import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "../renderer/i18n";
import { TaskWorkspaceComposer } from "../renderer/task-workspace/conversation";
import { cleanupRendererTestEnvironment } from "./helpers/rendererTestEnvironment";
import { readModel, recordId, selection } from "./helpers/taskWorkspaceConversationFixture";
import type { DesktopBridgeApi, DesktopAgentPromptTurnIdentity } from "@planweave-ai/runtime";

afterEach(cleanupRendererTestEnvironment);

const t = createTranslator("en");

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

function promptState(
  identity: DesktopAgentPromptTurnIdentity,
  terminal: "succeeded" | "cancelled" = "succeeded"
) {
  return {
    identity,
    phase: "terminal" as const,
    terminal,
    cancellationRequested: terminal === "cancelled",
    cancellable: false
  };
}

function retrySelection(runId: string) {
  const selectedRun = selection({ active: false, model: null, retry: true });
  const identity = selectedRun.item.run.capabilities.retry.identity;
  if (!identity) throw new Error("Expected retry identity fixture.");
  identity.runId = runId;
  identity.executorRunId = runId;
  identity.recordId = `T-001#B-001::${runId}`;
  return selectedRun;
}

describe("Task Workspace conversation actions", () => {
  it("shows thinking activity without its contents and clears it for output, cancellation and run changes", () => {
    const model = readModel();
    const selectedRun = selection({ model });
    const event = {
      version: "planweave.runner-event/v1" as const,
      sequence: 1,
      timestamp: "2026-07-13T00:00:00.000Z",
      identity: selectedRun.item.run.runIdentity,
      runner: {
        version: "planweave.runner/v1" as const,
        runnerKind: "acp" as const,
        agentId: "codex" as const
      },
      body: { kind: "activity" as const, activity: "thinking" as const }
    };
    const props = { api: {}, liveStatus: "live" as const, selectedRun, t };
    const thinking = { ...model, events: [event] };
    const view = render(<TaskWorkspaceComposer {...props} runnerModel={thinking} />);
    expect(screen.getByRole("status")).toHaveTextContent("Thinking");
    view.rerender(
      <TaskWorkspaceComposer
        {...props}
        runnerModel={{
          ...thinking,
          events: [
            event,
            {
              ...event,
              sequence: 2,
              body: {
                kind: "message",
                role: "assistant",
                messageId: "reply",
                chunk: true,
                content: "Answer",
                redaction: { classes: [], replaced: 0 }
              }
            }
          ]
        }}
      />
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    view.rerender(
      <TaskWorkspaceComposer {...props} runnerModel={{ ...thinking, terminal: true }} />
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    view.rerender(<TaskWorkspaceComposer {...props} runnerModel={thinking} />);
    expect(screen.getByRole("status")).toHaveTextContent("Thinking");
    view.rerender(
      <TaskWorkspaceComposer
        {...props}
        selectedRun={retrySelection("RUN-002")}
        runnerModel={readModel()}
      />
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("keeps cached A/B drafts and newer revisions when A succeeds after selecting B", async () => {
    const base = readModel();
    const first = { ...base, terminal: true, cursor: { ...base.cursor, terminal: true } };
    const identity = first.intervention.prompt.identity!;
    const second = {
      ...first,
      intervention: {
        ...first.intervention,
        prompt: {
          ...first.intervention.prompt,
          identity: { ...identity, recordId: "B", sessionId: "B" }
        }
      }
    };
    const pending = deferred<Awaited<ReturnType<DesktopBridgeApi["sendAgentPrompt"]>>>();
    const sendAgentPrompt = vi.fn<DesktopBridgeApi["sendAgentPrompt"]>(() => pending.promise);
    const api = { sendAgentPrompt };
    const props = (model: typeof first | null) => ({
      api,
      liveStatus: "live" as const,
      runnerModel: model,
      selectedRun: selection({ model, active: false }),
      t
    });
    const view = render(<TaskWorkspaceComposer {...props(first)} />);
    fireEvent.change(screen.getByLabelText("Message the agent"), { target: { value: "A draft" } });
    view.rerender(<TaskWorkspaceComposer {...props(second)} />);
    expect(screen.getByLabelText("Message the agent")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("Message the agent"), { target: { value: "B draft" } });
    view.rerender(<TaskWorkspaceComposer {...props(first)} />);
    expect(screen.getByLabelText("Message the agent")).toHaveValue("A draft");
    fireEvent.keyDown(screen.getByLabelText("Message the agent"), { key: "Enter" });
    fireEvent.change(screen.getByLabelText("Message the agent"), {
      target: { value: "A newer draft" }
    });
    view.rerender(<TaskWorkspaceComposer {...props(second)} />);
    expect(screen.getByLabelText("Message the agent")).toHaveValue("B draft");
    const request = sendAgentPrompt.mock.calls[0]![0];
    await act(async () => pending.resolve(promptState(request.identity)));
    expect(screen.getByLabelText("Message the agent")).toHaveValue("B draft");
    view.rerender(<TaskWorkspaceComposer {...props(null)} />);
    view.rerender(<TaskWorkspaceComposer {...props(first)} />);
    expect(screen.getByLabelText("Message the agent")).toHaveValue("A newer draft");
    view.unmount();
    render(<TaskWorkspaceComposer {...props(first)} />);
    expect(screen.getByLabelText("Message the agent")).toHaveValue("");
  });

  it("does not clear B when A's pending send succeeds", async () => {
    const first = readModel();
    const second = {
      ...first,
      intervention: {
        ...first.intervention,
        prompt: {
          ...first.intervention.prompt,
          identity: { ...first.intervention.prompt.identity!, sessionId: "B" }
        }
      }
    };
    const pending = deferred<Awaited<ReturnType<DesktopBridgeApi["sendAgentPrompt"]>>>();
    const sendAgentPrompt = vi.fn<DesktopBridgeApi["sendAgentPrompt"]>(() => pending.promise);
    const api = { sendAgentPrompt };
    const props = (model: typeof first) => ({
      api,
      liveStatus: "live" as const,
      runnerModel: model,
      selectedRun: selection({ model }),
      t
    });
    const view = render(<TaskWorkspaceComposer {...props(first)} />);
    fireEvent.change(screen.getByLabelText("Message the agent"), { target: { value: "A send" } });
    fireEvent.keyDown(screen.getByLabelText("Message the agent"), { key: "Enter" });
    view.rerender(<TaskWorkspaceComposer {...props(second)} />);
    fireEvent.change(screen.getByLabelText("Message the agent"), { target: { value: "B unsent" } });
    const request = sendAgentPrompt.mock.calls[0]![0];
    await act(async () => pending.resolve(promptState(request.identity)));
    expect(screen.getByLabelText("Message the agent")).toHaveValue("B unsent");
    view.rerender(<TaskWorkspaceComposer {...props(first)} />);
    expect(screen.getByLabelText("Message the agent")).toHaveValue("");
  });

  it("sends and stops only with exact selected session identities and renders no retry or resume action", async () => {
    const model = readModel();
    const selectedRun = selection({ model });
    const sendAgentPrompt = vi.fn(
      async (request: Parameters<DesktopBridgeApi["sendAgentPrompt"]>[0]) =>
        promptState(request.identity)
    );
    const cancelAgentRun = vi.fn(async () => undefined);
    render(
      <TaskWorkspaceComposer
        accessory={<span>Authoritative usage</span>}
        api={{ cancelAgentRun, sendAgentPrompt }}
        canvasRef={{ projectRoot: "/projects/demo", canvasId: "canvas-main" }}
        liveStatus="live"
        runnerModel={model}
        selectedRun={selectedRun}
        t={t}
      />
    );

    const input = screen.getByLabelText("Message the agent");
    expect(screen.getByTestId("task-workspace-composer")).toHaveClass("pointer-events-auto");
    expect(input.className).toContain("resize-none");
    expect(input.className).not.toContain("resize-y");
    fireEvent.change(input, { target: { value: "Continue with the focused fix" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await vi.waitFor(() =>
      expect(sendAgentPrompt).toHaveBeenCalledWith({
        version: "planweave.send-agent-prompt/v1",
        identity: expect.objectContaining({
          ...model.intervention.prompt.identity,
          version: "planweave.agent-prompt-turn/v1",
          turnId: expect.any(String)
        }),
        text: "Continue with the focused fix"
      })
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel run" }));
    expect(cancelAgentRun).toHaveBeenCalledWith(
      { projectRoot: "/projects/demo", canvasId: "canvas-main" },
      recordId,
      model.intervention.cancel.identity
    );
    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /continue session/i })).not.toBeInTheDocument();
    expect(screen.getByText("Authoritative usage")).toBeInTheDocument();
  });

  it("shows a dedicated stop control only while a completed continuation is in flight", async () => {
    const liveModel = readModel();
    const model = {
      ...liveModel,
      terminal: true,
      cursor: { ...liveModel.cursor, terminal: true },
      intervention: {
        ...liveModel.intervention,
        cancel: { available: false, reason: "Run finished.", identity: null }
      }
    };
    const selectedRun = selection({ active: false, model });
    const pending = deferred<Awaited<ReturnType<DesktopBridgeApi["sendAgentPrompt"]>>>();
    const sendAgentPrompt = vi.fn(() => pending.promise);
    const cancelAgentPromptTurn = vi.fn(async () => ({
      outcome: "cancel_requested" as const,
      state: null
    }));
    render(
      <TaskWorkspaceComposer
        api={{ cancelAgentPromptTurn, sendAgentPrompt }}
        liveStatus="unavailable"
        runnerModel={model}
        selectedRun={selectedRun}
        t={t}
      />
    );

    const input = screen.getByLabelText("Message the agent");
    fireEvent.change(input, { target: { value: "continue" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const stop = await screen.findByRole("button", { name: "Stop response" });
    const request = sendAgentPrompt.mock.calls[0]?.[0];
    if (!request) throw new Error("Expected versioned prompt request.");
    fireEvent.click(stop);

    await vi.waitFor(() => expect(cancelAgentPromptTurn).toHaveBeenCalledWith(request.identity));
    expect(screen.queryByRole("button", { name: "Cancel run" })).not.toBeInTheDocument();
    pending.resolve(promptState(request.identity, "cancelled"));
    await vi.waitFor(() =>
      expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument()
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("recovers the exact active continuation after unmount and remount", async () => {
    const liveModel = readModel();
    const model = {
      ...liveModel,
      terminal: true,
      cursor: { ...liveModel.cursor, terminal: true },
      intervention: {
        ...liveModel.intervention,
        prompt: { ...liveModel.intervention.prompt, inFlight: true },
        cancel: { available: false, reason: "Run finished.", identity: null }
      }
    };
    const selectedRun = selection({ active: false, model });
    const stableIdentity = model.intervention.prompt.identity;
    if (!stableIdentity) throw new Error("Expected prompt identity.");
    const turnIdentity = {
      ...stableIdentity,
      version: "planweave.agent-prompt-turn/v1" as const,
      turnId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    };
    const getCurrentAgentPromptTurn = vi.fn(async () => ({
      found: true as const,
      state: {
        ...promptState(turnIdentity),
        phase: "prompting" as const,
        terminal: null,
        cancellationRequested: false,
        cancellable: true
      }
    }));
    const cancelAgentPromptTurn = vi.fn(async () => ({
      outcome: "cancel_requested" as const,
      state: null
    }));
    const props = {
      api: { cancelAgentPromptTurn, getCurrentAgentPromptTurn },
      liveStatus: "unavailable" as const,
      runnerModel: model,
      selectedRun,
      t
    };

    const first = render(<TaskWorkspaceComposer {...props} />);
    expect(await screen.findByRole("button", { name: "Stop response" })).toBeInTheDocument();
    first.unmount();
    render(<TaskWorkspaceComposer {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: "Stop response" }));

    await vi.waitFor(() => expect(cancelAgentPromptTurn).toHaveBeenCalledWith(turnIdentity));
    expect(getCurrentAgentPromptTurn).toHaveBeenCalledTimes(2);
  });

  it("rechecks a missing turn when runtime becomes in flight and hides stop during cleaning", async () => {
    const baseModel = readModel();
    const identity = baseModel.intervention.prompt.identity;
    if (!identity) throw new Error("Expected prompt identity.");
    const completedModel = (inFlight: boolean) => ({
      ...baseModel,
      terminal: true,
      cursor: { ...baseModel.cursor, terminal: true },
      intervention: {
        ...baseModel.intervention,
        prompt: { ...baseModel.intervention.prompt, inFlight },
        cancel: { available: false, reason: "Run finished.", identity: null }
      }
    });
    const turnIdentity = {
      ...identity,
      version: "planweave.agent-prompt-turn/v1" as const,
      turnId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
    };
    const getCurrentAgentPromptTurn = vi
      .fn<DesktopBridgeApi["getCurrentAgentPromptTurn"]>()
      .mockResolvedValueOnce({ found: false, reason: "not_found" })
      .mockResolvedValueOnce({
        found: true,
        state: {
          ...promptState(turnIdentity),
          phase: "prompting",
          terminal: null,
          cancellable: true
        }
      })
      .mockResolvedValueOnce({
        found: true,
        state: {
          ...promptState(turnIdentity),
          phase: "cleaning",
          terminal: null,
          cancellable: false
        }
      });
    const api = { getCurrentAgentPromptTurn };
    const initial = completedModel(false);
    const view = render(
      <TaskWorkspaceComposer
        api={api}
        liveStatus="unavailable"
        runnerModel={initial}
        selectedRun={selection({ active: false, model: initial })}
        t={t}
      />
    );
    await vi.waitFor(() => expect(getCurrentAgentPromptTurn).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();

    const active = completedModel(true);
    view.rerender(
      <TaskWorkspaceComposer
        api={api}
        liveStatus="unavailable"
        runnerModel={active}
        selectedRun={selection({ active: false, model: active })}
        t={t}
      />
    );
    expect(await screen.findByRole("button", { name: "Stop response" })).toBeInTheDocument();

    const cleaning = { ...active };
    view.rerender(
      <TaskWorkspaceComposer
        api={api}
        liveStatus="unavailable"
        runnerModel={cleaning}
        selectedRun={selection({ active: false, model: cleaning })}
        t={t}
      />
    );
    await vi.waitFor(() =>
      expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument()
    );
    expect(getCurrentAgentPromptTurn).toHaveBeenCalledTimes(3);
  });

  it("ignores stale current-turn recovery after switching the selected run", async () => {
    const firstModel = readModel();
    const firstIdentity = firstModel.intervention.prompt.identity;
    if (!firstIdentity) throw new Error("Expected prompt identity.");
    const secondIdentity = {
      ...firstIdentity,
      recordId: "T-001#B-001::RUN-002",
      executorRunId: "RUN-002",
      sessionId: "session-2"
    };
    const completedModel = (identity: typeof firstIdentity) => ({
      ...firstModel,
      terminal: true,
      cursor: { ...firstModel.cursor, terminal: true },
      intervention: {
        ...firstModel.intervention,
        prompt: { ...firstModel.intervention.prompt, identity, inFlight: true },
        cancel: { available: false, reason: "Run finished.", identity: null }
      }
    });
    const firstCurrent =
      deferred<Awaited<ReturnType<DesktopBridgeApi["getCurrentAgentPromptTurn"]>>>();
    const secondCurrent =
      deferred<Awaited<ReturnType<DesktopBridgeApi["getCurrentAgentPromptTurn"]>>>();
    const getCurrentAgentPromptTurn = vi.fn((identity: typeof firstIdentity) =>
      identity.recordId === firstIdentity.recordId ? firstCurrent.promise : secondCurrent.promise
    );
    const cancelAgentPromptTurn = vi.fn(async () => ({
      outcome: "cancel_requested" as const,
      state: null
    }));
    const firstCompletedModel = completedModel(firstIdentity);
    const view = render(
      <TaskWorkspaceComposer
        api={{ cancelAgentPromptTurn, getCurrentAgentPromptTurn }}
        liveStatus="unavailable"
        runnerModel={firstCompletedModel}
        selectedRun={selection({ active: false, model: firstCompletedModel })}
        t={t}
      />
    );
    const secondCompletedModel = completedModel(secondIdentity);
    view.rerender(
      <TaskWorkspaceComposer
        api={{ cancelAgentPromptTurn, getCurrentAgentPromptTurn }}
        liveStatus="unavailable"
        runnerModel={secondCompletedModel}
        selectedRun={selection({ active: false, model: secondCompletedModel })}
        t={t}
      />
    );
    firstCurrent.resolve({
      found: true,
      state: {
        ...promptState({
          ...firstIdentity,
          version: "planweave.agent-prompt-turn/v1",
          turnId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        }),
        phase: "prompting",
        terminal: null,
        cancellable: true
      }
    });
    await act(async () => undefined);
    expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
    const secondTurn = {
      ...secondIdentity,
      version: "planweave.agent-prompt-turn/v1" as const,
      turnId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
    };
    secondCurrent.resolve({
      found: true,
      state: {
        ...promptState(secondTurn),
        phase: "prompting",
        terminal: null,
        cancellable: true
      }
    });
    fireEvent.click(await screen.findByRole("button", { name: "Stop response" }));

    await vi.waitFor(() => expect(cancelAgentPromptTurn).toHaveBeenCalledWith(secondTurn));
  });

  it("retries with the canonical capability identity and refreshes even without a runner model", async () => {
    const selectedRun = selection({ active: false, model: null, retry: true });
    const retryTaskWorkspaceRun = vi.fn(async () => undefined);
    const refresh = vi.fn();
    render(
      <TaskWorkspaceComposer
        api={{ retryTaskWorkspaceRun }}
        liveStatus="unavailable"
        refresh={refresh}
        runnerModel={null}
        selectedRun={selectedRun}
        t={t}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await vi.waitFor(() =>
      expect(retryTaskWorkspaceRun).toHaveBeenCalledWith(
        selectedRun.item.run.capabilities.retry.identity
      )
    );
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("recovers an interrupted ACP session with the canonical capability identity", async () => {
    const selectedRun = selection({ active: false, model: null, recovery: true });
    const recoverTaskWorkspaceAcpRun = vi.fn(async () => undefined);
    const refresh = vi.fn();
    render(
      <TaskWorkspaceComposer
        api={{ recoverTaskWorkspaceAcpRun }}
        liveStatus="unavailable"
        refresh={refresh}
        runnerModel={null}
        selectedRun={selectedRun}
        t={t}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Recover ACP session" }));

    await vi.waitFor(() =>
      expect(recoverTaskWorkspaceAcpRun).toHaveBeenCalledWith(
        selectedRun.item.run.capabilities.recoverAcpSession.identity,
        {
          source: "planweave-desktop",
          reason: "User requested recovery of an interrupted ACP session."
        }
      )
    );
    expect(refresh).toHaveBeenCalledOnce();
  });

  for (const label of ["Retry", "Recover ACP session"]) {
    const blocked = () => selection({ active: false, model: null, retry: true, recovery: true });
    const failure =
      "Error invoking remote method: Starting failed. The Block remains ready: EEXIST: file already exists, mkdir '/isolated/desktop/auto-run-ids'";
    function setup() {
      const pending = deferred<void>();
      const action = vi.fn(() => pending.promise);
      const api = { retryTaskWorkspaceRun: action, recoverTaskWorkspaceAcpRun: action };
      const refresh = vi.fn();
      const composer = (selectedRun: ReturnType<typeof blocked>) => (
        <TaskWorkspaceComposer
          api={api}
          liveStatus="unavailable"
          refresh={refresh}
          runnerModel={null}
          selectedRun={selectedRun}
          t={t}
        />
      );
      const view = render(composer(blocked()));
      fireEvent.click(screen.getByRole("button", { name: label }));
      return {
        pending,
        action,
        refresh,
        show: (run: ReturnType<typeof blocked>) => view.rerender(composer(run))
      };
    }
    it.each([true, false])(
      label + " keeps a readable failure on ready, refresh first=%s",
      async (first) => {
        const { pending, action, show } = setup();
        const ready = selection({ active: false, model: null });
        ready.block.status = "ready";
        if (first) show(ready);
        await act(async () => pending.reject(new Error(failure)));
        show(ready);
        expect(screen.getByRole("alert")).toHaveTextContent(failure);
        expect(screen.getByRole("alert")).not.toHaveClass("truncate");
        expect(screen.queryByRole("button", { name: label })).toBeNull();
        expect(action).toHaveBeenCalledOnce();
        show(blocked());
        expect(screen.queryByRole("alert")).toBeNull();
      }
    );
    it.each(["project", "record", "version"])(
      label + " drops stale results across a %s switch and return",
      async (change) => {
        const { pending, show } = setup();
        const next = blocked();
        if (change === "project") next.item.run.metadata.projectRoot = "/other";
        if (change === "record") next.item.run.record.recordId = "T-001#B-001::RUN-002";
        if (change === "version")
          for (const cap of [
            next.item.run.capabilities.retry,
            next.item.run.capabilities.recoverAcpSession
          ])
            if (cap.identity) cap.identity.targetVersion = "other";
        show(next);
        show(blocked());
        await act(async () => pending.reject(new Error(failure)));
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByRole("button", { name: label })).toBeEnabled();
      }
    );
    it(label + " clears a failed attempt on success", async () => {
      const { pending, action, refresh } = setup();
      await act(async () => pending.reject(new Error(failure)));
      expect(screen.getByRole("alert")).toHaveTextContent(failure);
      action.mockResolvedValueOnce(undefined);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: label }));
      });
      expect(refresh).toHaveBeenCalledOnce();
      expect(screen.queryByRole("alert")).toBeNull();
    });
  }

  it("does not keep a newly selected retry disabled while an older identity is pending", async () => {
    const first = retrySelection("RUN-001");
    const second = retrySelection("RUN-002");
    const firstRequest = deferred<void>();
    const retryTaskWorkspaceRun = vi.fn((identity) =>
      identity.runId === "RUN-001" ? firstRequest.promise : Promise.resolve()
    );
    const refresh = vi.fn();
    const { rerender } = render(
      <TaskWorkspaceComposer
        api={{ retryTaskWorkspaceRun }}
        liveStatus="unavailable"
        refresh={refresh}
        runnerModel={null}
        selectedRun={first}
        t={t}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    rerender(
      <TaskWorkspaceComposer
        api={{ retryTaskWorkspaceRun }}
        liveStatus="unavailable"
        refresh={refresh}
        runnerModel={null}
        selectedRun={second}
        t={t}
      />
    );
    const secondButton = screen.getByRole("button", { name: "Retry" });
    expect(secondButton).toBeEnabled();
    fireEvent.click(secondButton);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());

    await act(async () => firstRequest.resolve());
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("does not show an older retry failure after selecting a different identity", async () => {
    const first = retrySelection("RUN-001");
    const second = retrySelection("RUN-002");
    const firstRequest = deferred<void>();
    const retryTaskWorkspaceRun = vi.fn(() => firstRequest.promise);
    const { rerender } = render(
      <TaskWorkspaceComposer
        api={{ retryTaskWorkspaceRun }}
        liveStatus="unavailable"
        refresh={vi.fn()}
        runnerModel={null}
        selectedRun={first}
        t={t}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    rerender(
      <TaskWorkspaceComposer
        api={{ retryTaskWorkspaceRun }}
        liveStatus="unavailable"
        refresh={vi.fn()}
        runnerModel={null}
        selectedRun={second}
        t={t}
      />
    );
    await act(async () => firstRequest.reject(new Error("old retry failed")));

    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/old retry failed/)).not.toBeInTheDocument();
  });
});
