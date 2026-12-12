import type { DesktopProjectSummary, DesktopWatchRegistration } from "@planweave-ai/runtime";
import { desktopWatchRegistrationSchema } from "@planweave-ai/runtime/browser";

const registrations = new Map<string, DesktopWatchRegistration>();
const watchEventIdentitySchema = desktopWatchRegistrationSchema.strip();

export function beginDesktopWatchRegistration(
  project: Pick<DesktopProjectSummary, "rootPath" | "workspaceRoot">,
  canvasId: string | null,
  activateImmediately = true
) {
  const reference: DesktopWatchRegistration = {
    projectRoot: project.rootPath,
    workspaceRoot: project.workspaceRoot,
    canvasId,
    registrationId: crypto.randomUUID()
  };
  let retired = false;
  const activate = () => {
    if (!retired) registrations.set(reference.registrationId, reference);
  };
  if (activateImmediately) activate();
  return {
    reference,
    activate,
    retire() {
      retired = true;
      registrations.delete(reference.registrationId);
    }
  };
}

/** Every consumer receives only events belonging to a live registration in this renderer. */
export function isActiveDesktopWatchEvent(event: unknown): boolean {
  const parsed = watchEventIdentitySchema.safeParse(event);
  if (!parsed.success) return false;
  const reference = registrations.get(parsed.data.registrationId);
  return Boolean(
    reference &&
      reference.projectRoot === parsed.data.projectRoot &&
      reference.workspaceRoot === parsed.data.workspaceRoot &&
      (reference.canvasId ?? null) === (parsed.data.canvasId ?? null)
  );
}
