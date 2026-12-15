import { join } from "node:path";
import { homedir } from "node:os";
import { planweaveHomeIsolation, resolvePlanweaveHome } from "@planweave-ai/runtime";

export type DesktopHomePaths = {
  planweaveHome: string;
  desktopSettingsFile: string;
  terminalPreferencesFile: string;
  mcpTunnelDir: string;
  mcpTunnelConfigFile: string;
  mcpTunnelDownloadsDir: string;
  collaborationDir: string;
  collaborationProfilesFile: string;
  collaborationCredentialsFile: string;
  collaborationInvitationsFile: string;
  collaborationContentReplicasFile: string;
  collaborationRuntimeAvailabilityFile: string;
  collaborationWorkspaceCanvasPublishReceiptsFile: string;
  localCollaborationScopesFile: string;
  localCollaborationNetworkFile: string;
  exportedServerDataIdentityFile: string;
  localCollaborationServerDir: string;
  operatorControlDir: string;
  operatorProfilesFile: string;
  operatorCredentialsFile: string;
  operatorLocalAgentHostsFile: string;
};

export function desktopHomePaths(): DesktopHomePaths {
  const planweaveHome = resolvePlanweaveHome();
  const desktopSettingsHome =
    planweaveHomeIsolation()?.profile.root ??
    process.env.PLANWEAVE_DESKTOP_SMOKE_USER_DATA_DIR ??
    join(homedir(), ".planweave");
  const mcpTunnelDir = join(planweaveHome, "desktop", "mcp-tunnel");
  const collaborationDir = join(planweaveHome, "desktop", "collaboration");
  const operatorControlDir = join(planweaveHome, "desktop", "operator-control");
  return {
    planweaveHome,
    desktopSettingsFile: join(desktopSettingsHome, "config", "desktop-settings.json"),
    terminalPreferencesFile: join(planweaveHome, "config", "terminal-preferences.json"),
    mcpTunnelDir,
    mcpTunnelConfigFile: join(mcpTunnelDir, "config.json"),
    mcpTunnelDownloadsDir: join(mcpTunnelDir, "downloads"),
    collaborationDir,
    collaborationProfilesFile: join(collaborationDir, "profiles.json"),
    collaborationCredentialsFile: join(collaborationDir, "credentials.json"),
    collaborationInvitationsFile: join(collaborationDir, "invitations.json"),
    collaborationContentReplicasFile: join(collaborationDir, "content-replicas.json"),
    collaborationRuntimeAvailabilityFile: join(collaborationDir, "runtime-availability.json"),
    collaborationWorkspaceCanvasPublishReceiptsFile: join(
      collaborationDir,
      "workspace-canvas-publish-receipts.json"
    ),
    localCollaborationScopesFile: join(collaborationDir, "local-scopes.json"),
    localCollaborationNetworkFile: join(collaborationDir, "local-network.json"),
    exportedServerDataIdentityFile: join(collaborationDir, "exported-server-data-identity.json"),
    localCollaborationServerDir: join(planweaveHome, "desktop", "local-collaboration-server"),
    operatorControlDir,
    operatorProfilesFile: join(operatorControlDir, "profiles.json"),
    operatorCredentialsFile: join(operatorControlDir, "credentials.json"),
    operatorLocalAgentHostsFile: join(operatorControlDir, "local-agent-hosts.json")
  };
}
