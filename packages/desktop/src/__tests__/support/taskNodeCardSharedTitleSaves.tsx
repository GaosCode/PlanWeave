import { useMemo } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { it, expect, vi } from "vitest";
import { decodeCanvasReplicaDocument, projectCanvasReplicaDocument } from "@planweave-ai/runtime";
import {
  actor,
  canvasCommandServiceFixture,
  submitBody
} from "../../../../server/src/__tests__/support/canvasCommandServiceFixture";
import { canvasReplicaProjectionToDesktopGraph } from "../../renderer/collaboration/canvasReplicaGraphAdapter";
import { TaskNodeCard } from "../../renderer/graph/TaskNodeCard";
import { usePromptDrafts } from "../../renderer/hooks/usePromptDrafts";
import {
  useWorkspaceCanvasCommands,
  type WorkspaceCanvasCommandBridge
} from "../../renderer/hooks/useWorkspaceCanvasCommands";
import { createTranslator } from "../../renderer/i18n";
import type {
  WorkspaceCanvasProjection,
  WorkspaceCanvasProjectionSignal
} from "../../shared/workspaceCanvasProjection";
import type { WorkspaceCanvasLocator } from "../../shared/canvasLocator";
import { nodeData } from "../helpers/taskNodeCardFixtures";
import { deferred, project } from "../helpers/desktopProjectFixtures";

async function renderSharedCard(withLocalProject: boolean, firstReply?: Promise<void>) {
  const { service, repository, contentVersions } = await canvasCommandServiceFixture();
  const scope = { workspaceId: "w", projectId: "p", canvasId: "default" };
  const locator: WorkspaceCanvasLocator = {
    kind: "workspace",
    connectionProfileId: "profile",
    ...scope
  };
  const readProjection = (): WorkspaceCanvasProjection => {
    const head = contentVersions.head(scope)!;
    const version = contentVersions.readVersion(scope, head.content)!;
    const content = projectCanvasReplicaDocument(decodeCanvasReplicaDocument(version.content));
    return {
      locator,
      status: "accepted",
      authorityMode: "server_authoritative",
      readOnly: false,
      cachedAt: null,
      conflict: null,
      rejectCode: null,
      initialRuntimeAvailability: null,
      replica: {
        bindingKind: "remote",
        authorityId: "owner",
        ...scope,
        revision: repository.head(scope).revision,
        contentDigest: head.content.canonicalDigest,
        canEdit: true,
        optimisticOperationIds: [],
        rejections: [],
        content
      }
    };
  };
  const initial = readProjection();
  const titleOf = (projection: WorkspaceCanvasProjection) =>
    projection.replica.content.tasks.find((task) => task.taskId === "T-001")!.title;
  let observer: ((signal: WorkspaceCanvasProjectionSignal) => void) | undefined;
  let operation = 0;
  const submit = vi.fn<WorkspaceCanvasCommandBridge["submitWorkspaceCanvasCommand"]>(
    async ({ intent }) => {
      const result = await service.submit(
        actor("owner"),
        submitBody(`local-${++operation}`, repository.head(scope).revision, intent)
      );
      const projection = readProjection();
      observer?.({ type: "workspace.canvas.projection", projection });
      if (operation === 1 && firstReply) await firstReply;
      return result.type === "canvas.command.accepted"
        ? { ...readProjection(), acceptedCommand: result }
        : { ...projection, status: "rejected", rejectCode: result.code };
    }
  );
  const api: WorkspaceCanvasCommandBridge = {
    submitWorkspaceCanvasCommand: submit,
    openWorkspaceCanvasSession: async () => initial,
    reconnectWorkspaceCanvasSession: async () => readProjection(),
    closeWorkspaceCanvasSession: vi.fn(),
    onWorkspaceCanvasProjectionSignal: (callback) => {
      observer = callback;
      return () => {
        observer = undefined;
      };
    }
  };
  const t = createTranslator("en");
  const refreshGraph = vi.fn(async () => {});
  function SharedCard() {
    const workspace = useWorkspaceCanvasCommands({
      authorityKey: "owner",
      locator,
      api,
      sessionConnected: true,
      t
    });
    const graph = useMemo(
      () =>
        workspace.projection
          ? canvasReplicaProjectionToDesktopGraph(workspace.projection, null)
          : null,
      [workspace.projection]
    );
    const drafts = usePromptDrafts({
      graph,
      graphReadSequence: 0,
      refreshGraph,
      selectedCanvasId: null,
      selectedProject: withLocalProject ? project : null,
      setError: vi.fn(),
      workspaceCanvas: workspace
    });
    const task = graph?.tasks.find((item) => item.taskId === "T-001");
    if (!task) return null;
    const data = nodeData({
      task,
      promptDraft: drafts.promptDrafts[task.taskId] ?? task.promptMarkdown,
      saveState: drafts.saveStates[task.taskId] ?? "idle",
      promptConflict: drafts.promptConflicts.find((item) => item.taskId === task.taskId),
      onPromptChange: drafts.handlePromptChange,
      onPromptSave: drafts.handlePromptSave,
      titleDraft: drafts.titleDrafts[task.taskId] ?? task.title,
      titleSaveError: drafts.titleSaveErrors[task.taskId],
      onTitleChange: drafts.handleTitleChange,
      onTitleSave: drafts.handleTitleSave,
      onTitleRetry: drafts.handleTitleRetry
    });
    return (
      <>
        <output>{workspace.projection?.revision}</output>
        <TaskNodeCard {...({ data, selected: false } as Parameters<typeof TaskNodeCard>[0])} />
      </>
    );
  }
  render(<SharedCard />);
  const input = await screen.findByDisplayValue(titleOf(initial));
  const savePeerTitle = async () => {
    const peerResult = await service.submit(
      actor("editor"),
      submitBody("peer", repository.head(scope).revision, {
        kind: "update_task_fields",
        taskId: "T-001",
        fields: { title: "Peer title" }
      })
    );
    expect(peerResult.type).toBe("canvas.command.accepted");
    const peer = readProjection();
    await act(async () => observer?.({ type: "workspace.canvas.projection", projection: peer }));
    return peer;
  };
  async function savePeerPrompt(markdown = "Peer body", notify = true) {
    const peer = await service.submit(
      actor("editor"),
      submitBody(
        `peer-prompt-${repository.head(scope).revision}`,
        repository.head(scope).revision,
        {
          kind: "update_task_prompt",
          taskId: "T-001",
          promptMarkdown: markdown
        }
      )
    );
    expect(peer.type).toBe("canvas.command.accepted");
    if (notify)
      await act(async () =>
        observer?.({ type: "workspace.canvas.projection", projection: readProjection() })
      );
  }
  return {
    input,
    initial,
    readProjection,
    savePeerPrompt,
    savePeerTitle,
    submit,
    titleOf,
    refreshGraph
  };
}

it.each([
  "with a local project",
  "in a remote-only workspace"
])("guards a shared card rename in its original content version %s", async (mode) => {
  const { input, initial, readProjection, savePeerTitle, submit, titleOf, refreshGraph } =
    await renderSharedCard(mode === "with a local project");
  fireEvent.change(input, { target: { value: "Local draft" } });
  expect(input).toHaveValue("Local draft");
  const peer = await savePeerTitle();
  expect(screen.getByRole("status")).toHaveTextContent("1");
  expect(input).toHaveValue("Local draft");
  await act(async () => fireEvent.blur(input));
  expect(titleOf(readProjection())).toBe("Peer title");
  expect(readProjection().replica).toMatchObject({
    revision: 1,
    contentDigest: peer.replica.contentDigest
  });
  expect(submit.mock.calls[0][0].intent).toMatchObject({
    fields: { baseContentDigest: initial.replica.contentDigest }
  });
  expect(input).toHaveAccessibleDescription("Title not saved");
  expect(input).toHaveValue("Local draft");
  const user = userEvent.setup();
  await user.click(input);
  const retryTitle = mode === "with a local project" ? "Retried draft" : "Local draft";
  if (retryTitle !== "Local draft") fireEvent.change(input, { target: { value: retryTitle } });
  await user.click(screen.getByRole("button", { name: "Save" }));
  const accepted = readProjection();
  expect(titleOf(accepted)).toBe(retryTitle);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(accepted.replica.revision).toBe(2);
  expect(submit.mock.calls[1][0].intent).toMatchObject({
    fields: { baseContentDigest: peer.replica.contentDigest }
  });
  await waitFor(() => expect(input).not.toHaveAttribute("aria-invalid"));
  fireEvent.change(input, { target: { value: "Uncontested title" } });
  await act(async () => fireEvent.blur(input));
  expect(titleOf(readProjection())).toBe("Uncontested title");
  expect(readProjection().replica.revision).toBe(3);
  expect(submit.mock.calls[2][0].intent).toMatchObject({
    fields: { baseContentDigest: accepted.replica.contentDigest }
  });
  expect(refreshGraph).not.toHaveBeenCalled();
});

it.each([
  "receipt before editing",
  "receipt after editing",
  "blur before receipt",
  "peer writes before receipt"
])("saves a successor shared title against its own command receipt: %s", async (order) => {
  const gate = deferred<void>();
  const { input, readProjection, savePeerTitle, submit, titleOf } = await renderSharedCard(
    false,
    gate.promise
  );
  fireEvent.change(input, { target: { value: "First self save" } });
  fireEvent.blur(input);
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("1"));
  const first = readProjection();
  expect(titleOf(first)).toBe("First self save");
  if (order === "receipt before editing") await act(async () => gate.resolve());
  fireEvent.change(input, { target: { value: "Second self save" } });
  fireEvent.change(input, { target: { value: "Final self save" } });
  if (order === "peer writes before receipt") await savePeerTitle();
  if (order === "blur before receipt") fireEvent.blur(input);
  await act(async () => gate.resolve());
  expect(input).toHaveValue("Final self save");
  if (order !== "blur before receipt") await act(async () => fireEvent.blur(input));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  expect(submit.mock.calls[1][0].intent).toMatchObject({
    fields: { baseContentDigest: first.replica.contentDigest }
  });
  const head = readProjection();
  expect(head.replica.revision).toBe(2);
  if (order === "peer writes before receipt") {
    expect(titleOf(head)).toBe("Peer title");
    expect(input).toHaveAccessibleDescription("Title not saved");
  } else {
    expect(titleOf(head)).toBe("Final self save");
    expect(input).not.toHaveAttribute("aria-invalid");
  }
});

it.each([
  false,
  true
])("saves a remote-only card prompt against its edit baseline (peer=%s)", async (peer) => {
  const h = await renderSharedCard(false);
  const input = screen.getByRole("textbox", { name: "T-001 prompt" });
  const server = () => h.readProjection().replica;
  const body = () => server().content.tasks.find((t) => t.taskId === "T-001")!.promptMarkdown;
  fireEvent.focus(input);
  await act(async () => fireEvent.blur(input));
  expect(h.submit).toHaveBeenCalledTimes(0);
  fireEvent.change(input, { target: { value: "My body" } });
  if (peer) await h.savePeerPrompt();
  const expectedBase = server().contentDigest;
  await act(async () => fireEvent.blur(input));
  if (peer) {
    expect(input).toHaveValue("My body");
    expect(screen.getByText("Prompt not saved")).toBeVisible();
    expect(body()).toBe("Peer body");
    expect(server().revision).toBe(1);
    expect(screen.getByText("Peer body")).toBeVisible();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save Prompt" })));
  }
  expect(body()).toBe("My body");
  expect(server().revision).toBe(peer ? 2 : 1);
  expect(screen.queryByText("Prompt not saved")).toBeNull();
  expect(h.submit).toHaveBeenCalledTimes(1);
  expect(h.submit.mock.calls[0][0].intent).toMatchObject({
    kind: "update_task_prompt",
    baseContentDigest: expectedBase
  });
});

it("keeps the draft when a peer saves again after the shared conflict was presented", async () => {
  const h = await renderSharedCard(false);
  const prompt = screen.getByRole("textbox", { name: "T-001 prompt" });
  fireEvent.change(prompt, { target: { value: "Draft" } });
  await h.savePeerPrompt("Peer one", false);
  await act(async () => fireEvent.blur(prompt));
  expect(h.submit.mock.calls[0][0].intent).toMatchObject({
    baseContentDigest: h.initial.replica.contentDigest
  });
  expect(await screen.findByText("Peer one")).toBeVisible();
  const first = h.readProjection();
  await h.savePeerPrompt("Peer two", false);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save Prompt" })));
  expect(h.submit.mock.calls[1][0].intent).toMatchObject({
    baseContentDigest: first.replica.contentDigest
  });
  expect(await screen.findByText("Peer two")).toBeVisible();
  expect(prompt).toHaveValue("Draft");
  expect(h.readProjection().replica.revision).toBe(2);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save Prompt" })));
  expect(screen.queryByText("Prompt not saved")).toBeNull();
  expect(h.readProjection().replica.revision).toBe(3);
});
