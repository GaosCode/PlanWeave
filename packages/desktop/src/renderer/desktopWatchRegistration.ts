import type {
  DesktopProjectSummary,
  DesktopWatchRegistration,
  DesktopPackageFileChangeEvent
} from "@planweave-ai/runtime";
import {
  desktopWatchRegistrationSchema,
  projectInstanceIdentity
} from "@planweave-ai/runtime/browser";

export function desktopWatchScopeKey(
  home: string | undefined,
  project: DesktopProjectSummary | null,
  canvasId: string | null
) {
  return JSON.stringify([home, project && projectInstanceIdentity(project), canvasId]);
}

type PendingPackageWatch = {
  isCurrent: () => boolean;
  observe: (event: DesktopPackageFileChangeEvent) => void;
};
type Registration = {
  reference: DesktopWatchRegistration;
  phase: "pending" | "established" | "active" | "retired";
  owner?: PendingPackageWatch;
};
const registrations = new Map<string, Registration>();
const watchEventIdentitySchema = desktopWatchRegistrationSchema.strip();

export function beginDesktopWatchRegistration(
  project: Pick<DesktopProjectSummary, "rootPath" | "workspaceRoot">,
  canvasId: string | null,
  owner?: PendingPackageWatch
) {
  const reference: DesktopWatchRegistration = {
    projectRoot: project.rootPath,
    workspaceRoot: project.workspaceRoot,
    canvasId,
    registrationId: crypto.randomUUID()
  };
  const state: Registration = { reference, phase: owner ? "pending" : "active", owner };
  registrations.set(reference.registrationId, state);
  return {
    reference,
    establish() {
      if (state.phase !== "pending" || !owner?.isCurrent()) return false;
      state.phase = "established";
      return true;
    },
    activate() {
      if (state.phase === "established" && owner?.isCurrent()) state.phase = "active";
    },
    isActive: () => state.phase === "active",
    retire() {
      state.phase = "retired";
      registrations.delete(reference.registrationId);
    }
  };
}

export function isActiveDesktopWatchEvent(event: unknown, listener?: unknown): boolean {
  const parsed = watchEventIdentitySchema.safeParse(event);
  if (!parsed.success) return false;
  const state = registrations.get(parsed.data.registrationId);
  if (!state || state.owner?.isCurrent() === false) return false;
  if (state.phase !== "active" && state.owner?.observe !== listener) return false;
  const { reference } = state;
  return (
    reference.projectRoot === parsed.data.projectRoot &&
    reference.workspaceRoot === parsed.data.workspaceRoot &&
    (reference.canvasId ?? null) === (parsed.data.canvasId ?? null)
  );
}
