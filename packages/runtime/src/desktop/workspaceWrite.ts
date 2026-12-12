import { assertCurrentProjectWorkspace } from "../project.js";
import { withDesktopProjectRead } from "./projectApi.js";
import { resolvePlanweaveHome } from "../paths.js";
import { desktopProjectPromptIdentitySchema } from "./types/desktopProjectRenameInputSchema.js";
import {
  assertWorkspaceWriteAuthority,
  runWithWorkspaceWriteAuthority,
  workspaceWriteConflict
} from "../fs/workspaceWriteAuthority.js";

export async function withDesktopWorkspaceWrite<T>(
  input: {
    expectedIdentity: unknown;
    projectRoot?: unknown;
    projectId?: unknown;
    checkSession: () => boolean;
  },
  apply: () => T | Promise<T>
): Promise<T> {
  const expected = desktopProjectPromptIdentitySchema.parse(input.expectedIdentity);
  if (
    (input.projectRoot !== undefined && input.projectRoot !== expected.rootPath) ||
    (input.projectId !== undefined && input.projectId !== expected.projectId) ||
    (input.projectRoot === undefined && input.projectId === undefined)
  )
    throw workspaceWriteConflict();
  const home = resolvePlanweaveHome();
  const checkSession = () => home === resolvePlanweaveHome() && input.checkSession();
  const confirm = async () => {
    try {
      await withDesktopProjectRead(expected.rootPath, expected, (workspace) =>
        assertCurrentProjectWorkspace(workspace)
      );
    } catch (cause) {
      assertWorkspaceWriteAuthority();
      if (!(cause instanceof Error && "kind" in cause && cause.kind === "conflict")) throw cause;
      throw Object.assign(workspaceWriteConflict(), { cause });
    }
  };
  return runWithWorkspaceWriteAuthority({ expected, checkSession, confirm }, async () => {
    assertWorkspaceWriteAuthority();
    await confirm();
    assertWorkspaceWriteAuthority();
    return apply();
  });
}
