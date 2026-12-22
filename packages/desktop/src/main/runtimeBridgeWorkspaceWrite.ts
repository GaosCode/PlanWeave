import { getAutoRunState, withDesktopWorkspaceWrite } from "@planweave-ai/runtime";
import type { IpcMainInvokeEvent } from "electron";
import type { DesktopBridgeMainInvokeMethod } from "../shared/ipcChannels.js";
import { needsWorkspaceOwner, workspaceWritePolicy } from "../shared/workspaceWritePolicy.js";
import { captureDesktopInspectorHome, desktopInspectorCanvas } from "./desktopInspectorHome.js";
import { isRecord } from "./runtimeBridgeValidationFailure.js";

export function invokeWorkspaceCommand<T>(
  method: DesktopBridgeMainInvokeMethod,
  event: IpcMainInvokeEvent,
  args: unknown[],
  invoke: () => T
) {
  const first = args[0];
  const input = isRecord(first) ? first : null;
  const rule = workspaceWritePolicy[method];
  if (
    rule !== "inspector" &&
    input &&
    ("expectedIdentity" in input || "inspector" in input) &&
    "projectRoot" in input
  ) {
    const { expectedIdentity, inspector, ...ref } = input;
    args[0] = ref;
  }
  if (!needsWorkspaceOwner(method)) return invoke();
  const home = captureDesktopInspectorHome();
  const inspector = desktopInspectorCanvas(event.sender);
  const checkSession = () => captureDesktopInspectorHome() === home;
  const request = method === "sendAgentPrompt" ? input?.identity : input;
  const ref =
    rule === "inspector"
      ? input?.canvas
      : rule === "agent" && isRecord(request)
        ? request.ref
        : input;
  const canvas = isRecord(ref) ? ref : null;
  if (
    inspector &&
    (!canvas ||
      canvas.projectRoot !== inspector.projectRoot ||
      (canvas.canvasId ?? "default") !== (inspector.canvasId ?? "default"))
  )
    throw new Error("Inspector canvas identity changed.");
  const expectedIdentity = inspector
    ? inspector.expectedIdentity
    : rule === "canvas" || rule === "inspector"
      ? canvas?.expectedIdentity
      : args.at(-1);
  if (rule === "run") {
    if (typeof first !== "string") throw new Error("Expected a run ID.");
    if (
      method === "stopAutoRun" &&
      isRecord(expectedIdentity) &&
      "cancelledStart" in expectedIdentity
    ) {
      const { cancelledStart, ...owner } = expectedIdentity;
      return withDesktopWorkspaceWrite(
        { expectedIdentity: owner, projectRoot: owner.rootPath, checkSession },
        invoke
      );
    }
    const { command, ...owner } = isRecord(expectedIdentity) ? expectedIdentity : {};
    return getAutoRunState(first).then((run) =>
      withDesktopWorkspaceWrite(
        {
          expectedIdentity: command === undefined ? expectedIdentity : owner,
          projectRoot: run.projectRoot,
          checkSession
        },
        invoke
      )
    );
  }
  const target =
    rule === "id"
      ? { projectId: first }
      : rule === "reference"
        ? { projectId: input?.projectId }
        : rule === "root"
          ? { projectRoot: first }
          : { projectRoot: canvas?.projectRoot };
  return withDesktopWorkspaceWrite({ ...target, expectedIdentity, checkSession }, invoke);
}
