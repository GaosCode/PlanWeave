import { runManagementAuthorizationSmoke } from "./smokeManagementAuthorization.js";
import { runManagementServerSwitchSmoke } from "./smokeManagementServerSwitch.js";
import { runRemoteAgentCatalogSmoke } from "./smokeRemoteAgentCatalog.js";
import { runCollaborationAccessibilitySmoke } from "./smokeCollaborationAccessibility.js";
import type { BrowserWindow } from "electron";
import { pressSmokeKey } from "./smokeKeyboard.js";

async function runLiveCollaborationSmoke(window: BrowserWindow): Promise<Record<string, unknown>> {
  const serverBaseUrl = process.env.PLANWEAVE_DESKTOP_SMOKE_COLLABORATION_SERVER_URL;
  const projectId = process.env.PLANWEAVE_DESKTOP_SMOKE_COLLABORATION_PROJECT_ID;
  if (!serverBaseUrl || !projectId) {
    throw new Error("Live collaboration smoke fixture configuration is incomplete.");
  }

  await window.webContents.executeJavaScript(`
    (() => {
      const navigation = document.querySelector('[data-testid="sidebar-people"]');
      if (!(navigation instanceof HTMLElement)) {
        throw new Error("People navigation was not rendered.");
      }
      navigation.focus();
      return true;
    })()
  `);
  const keyboardFocusedTestId = (await window.webContents.executeJavaScript(`
    document.activeElement instanceof HTMLElement ? document.activeElement.dataset.testid ?? null : null
  `)) as string | null;
  await pressSmokeKey(window, "Enter");
  const keyboardOpenedPeopleView = (await window.webContents.executeJavaScript(`
    (async () => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (document.querySelector('[data-testid="people-view"]')) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    })()
  `)) as boolean;
  if (!keyboardOpenedPeopleView) {
    throw new Error(
      `People keyboard action did not open the member page in Chromium (activeElement=${keyboardFocusedTestId ?? "none"}).`
    );
  }
  await window.webContents.executeJavaScript(`
    (() => {
      if (document.querySelector('[data-testid="people-view"]')) return true;
      const navigation = document.querySelector('[data-testid="sidebar-people"]');
      if (!(navigation instanceof HTMLElement)) {
        throw new Error("People navigation disappeared before opening the page.");
      }
      navigation.click();
      return true;
    })()
  `);

  const connection = (await window.webContents.executeJavaScript(`
    (async () => {
      const waitFor = async (predicate, label) => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const value = predicate();
          if (value) return value;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error("Timed out waiting for " + label);
      };
      const visible = (element) => {
        if (!(element instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(element);
        return style.visibility !== "hidden" && style.display !== "none" && element.offsetParent !== null;
      };
      const click = async (testId) => {
        const target = await waitFor(() => {
          const element = document.querySelector('[data-testid="' + testId + '"]');
          return element && visible(element) ? element : null;
        }, testId);
        target.focus?.();
        target.click();
        await new Promise((resolve) => setTimeout(resolve, 50));
      };

      await waitFor(
        () => document.querySelector('[data-testid="collaboration-workspace-onboarding"]'),
        "collaboration workspace onboarding"
      );
      await click("collaboration-onboarding-create");
      await waitFor(
        () => document.querySelector('[data-testid="collaboration-onboarding-existing-server"]'),
        "existing Server onboarding choice"
      );
      await click("collaboration-onboarding-existing-server");
      await waitFor(
        () => document.querySelector('[data-testid="people-connect-form"]'),
        "existing Server connection form"
      );
      await waitFor(
        () => document.querySelector('[data-testid="people-connect-setup-details"]'),
        "complete setup handoff input"
      );
      await waitFor(
        () => document.querySelector('[data-testid="people-connect-submit"]'),
        "existing Server connection submit"
      );
      const collaborationApi = window.planweaveCollaboration;
      if (!collaborationApi) throw new Error("Typed collaboration bridge is unavailable.");
      const profileId = "desktop-smoke-owner";
      await collaborationApi.upsertCollaborationProfile({
        profileId,
        displayName: "Desktop smoke owner",
        serverBaseUrl: ${JSON.stringify(serverBaseUrl)},
        projectId: ${JSON.stringify(projectId)},
        allowInsecureTransport: true,
        endpoint: {
          topology: "loopback_http",
          serverOrigin: ${JSON.stringify(serverBaseUrl)},
          allowedClientOrigins: [${JSON.stringify(serverBaseUrl)}],
          tlsTrust: "not_applicable"
        }
      });
      await collaborationApi.bootstrapCollaborationOwner({
        profileId,
        request: { displayName: "Desktop smoke owner" }
      });
      await collaborationApi.connectCollaborationSession({ profileId });

      await click("people-section-members");
      const panel = await waitFor(
        () => {
          const element = document.querySelector('[data-testid="people-panel"]');
          return element instanceof HTMLElement && element.getAttribute("data-mode") === "ready"
            ? element
            : null;
        },
        "connected People panel"
      );
      const memberRows = [...document.querySelectorAll('[data-testid="people-member-row"]')];
      if (memberRows.length < 1) throw new Error("Connected People panel did not show the bootstrapped owner.");
      const status = await window.planweaveCollaboration?.getCollaborationStatus();
      if (!status || !["connected", "ready"].includes(status.session.phase)) {
        throw new Error("Typed collaboration bridge did not reach a connected session.");
      }
      return {
        panelMode: panel.getAttribute("data-mode"),
        memberCount: memberRows.length,
        sessionPhase: status.session.phase,
        keyboardOpenedPeopleView: ${JSON.stringify(keyboardOpenedPeopleView)}
      };
    })()
  `)) as Record<string, unknown>;

  const collaborationResult = (await window.webContents.executeJavaScript(`
    (async () => {
      const waitFor = async (predicate, label) => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const value = predicate();
          if (value) return value;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error("Timed out waiting for " + label);
      };
      const workItem = { kind: "block", canvasId: "default", blockRef: "T-001#B-001" };
      const collaboration = window.planweaveCollaboration;
      if (!collaboration) throw new Error("Inspector collaboration bridge is unavailable.");
      const operationScope = (await collaboration.getCollaborationStatus()).session.operationScope;
      if (!operationScope) throw new Error("Inspector verified collaboration session is unavailable.");
      let observerEventCount = 0;
      let firstObserverEventAt = null;
      const stopObserving = collaboration.onCollaborationObserverSignal((signal) => {
        if (signal.type === "human.observer.event") {
          observerEventCount += 1;
          firstObserverEventAt ??= performance.now();
        }
      });
      const burstStartedAt = performance.now();
      const bodies = Array.from({ length: 6 }, (_, index) =>
        "Desktop smoke live collaboration burst " + index
      );
      for (const body of bodies) {
        await collaboration.createCollaborationComment({ operationScope, workItem, body });
      }
      await waitFor(
        () => observerEventCount > 0,
        "human observer event after comment burst"
      );
      const comments = await collaboration.listCollaborationComments({ operationScope, workItem, limit: 50 });
      const activity = await collaboration.listCollaborationActivity({
        operationScope,
        workItem,
        limit: 50
      });
      if (comments.items.length < bodies.length || activity.items.length < bodies.length) {
        throw new Error("Live collaboration bridge did not expose the comment/activity mutation.");
      }
      const observerRenderMs = firstObserverEventAt === null
        ? null
        : Math.round(performance.now() - firstObserverEventAt);
      stopObserving();
      return {
        commentCount: comments.items.length,
        activityCount: activity.items.length,
        observerEventCount,
        observerRenderMs,
        burstDurationMs: Math.round(performance.now() - burstStartedAt),
        commentsVisible: comments.items.length >= bodies.length,
        activityVisible: activity.items.length >= bodies.length
      };
    })()
  `)) as Record<string, unknown>;
  return {
    ...connection,
    ...collaborationResult,
    liveServer: true,
    typedBridge: true,
    rendererObserverSignal: true
  };
}

export async function runLocalCollaborationSmoke(
  window: BrowserWindow
): Promise<Record<string, unknown>> {
  const authorityProjectId = process.env.PLANWEAVE_DESKTOP_SMOKE_AUTHORITY_PROJECT_ID;
  if (!authorityProjectId) {
    throw new Error("Local collaboration smoke authority project id is required.");
  }
  return window.webContents.executeJavaScript(`
    (async () => {
      const runtime = window.planweave;
      const collaboration = window.planweaveCollaboration;
      if (!runtime || !collaboration) {
        throw new Error("Packaged local collaboration bridges are unavailable.");
      }
      const projects = await runtime.listProjects();
      const project = projects.find(
        (item) => typeof item.projectId === "string" && typeof item.activeCanvasId === "string"
      );
      if (!project || !project.activeCanvasId) {
        throw new Error("Packaged smoke project selection is unavailable.");
      }
      const selection = { projectId: project.projectId, canvasId: project.activeCanvasId };
      const scopeCatalog = await collaboration.setLocalCollaborationTrustedScopes({
        scopes: [selection]
      });
      if (scopeCatalog.selectedCount !== 1) {
        throw new Error("Local collaboration scope selection was not persisted.");
      }
      const activated = await collaboration.getLocalCollaborationServerStatus();
      if (activated.state !== "running") {
        throw new Error("Local collaboration server did not start automatically for the selected canvas.");
      }
      const registration = await collaboration.registerLocalCollaborationCurrentProject({
        selection
      });
      if (
        registration.projectId !== ${JSON.stringify(authorityProjectId)} ||
        registration.canvasId !== selection.canvasId
      ) {
        throw new Error("Local collaboration registration did not use the explicit canvas selection.");
      }
      const invitation = await collaboration.createCollaborationInvitation({
        idempotencyKey: crypto.randomUUID()
      });
      if (!/^pw_inv_[A-Za-z0-9_-]{43}$/.test(invitation.invitationToken)) {
        throw new Error("Local collaboration did not create a complete invitation token.");
      }
      const trustedScopes = await collaboration.listLocalCollaborationTrustedScopes();
      const matchingScopes = trustedScopes.filter(
        (scope) =>
          scope.projectId === ${JSON.stringify(authorityProjectId)} &&
          scope.canvasId === selection.canvasId
      );
      if (matchingScopes.length !== 1) {
        throw new Error("Local collaboration server did not expose exactly one selected trusted scope.");
      }
      if (!activated.profile) {
        throw new Error("Local collaboration server did not expose a profile after activation.");
      }
      let collaborationStatus = await collaboration.getCollaborationStatus();
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const activeProfile = collaborationStatus.profiles.find(
          (profile) => profile.profileId === collaborationStatus.activeProfileId
        );
        if (
          activeProfile?.serverBaseUrl === activated.profile.serverBaseUrl &&
          activeProfile?.projectId === ${JSON.stringify(authorityProjectId)} &&
          ["connected", "ready"].includes(collaborationStatus.session.phase)
        ) {
          break;
        }
        if (collaborationStatus.session.phase === "error") {
          throw new Error(
            "Local collaboration owner session failed: " +
              (collaborationStatus.session.lastErrorCode ?? "unknown_error")
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        collaborationStatus = await collaboration.getCollaborationStatus();
      }
      const activeProfile = collaborationStatus.profiles.find(
        (profile) => profile.profileId === collaborationStatus.activeProfileId
      );
      if (
        activeProfile?.serverBaseUrl !== activated.profile.serverBaseUrl ||
        activeProfile?.projectId !== ${JSON.stringify(authorityProjectId)} ||
        !["connected", "ready"].includes(collaborationStatus.session.phase)
      ) {
        throw new Error(
          "Local collaboration owner session was not restored automatically: " +
            JSON.stringify({
              activeProfileMatchesServer:
                activeProfile?.serverBaseUrl === activated.profile.serverBaseUrl,
              activeProfileMatchesProject:
                activeProfile?.projectId === ${JSON.stringify(authorityProjectId)},
              phase: collaborationStatus.session.phase,
              detail: collaborationStatus.session.detail,
              lastErrorCode: collaborationStatus.session.lastErrorCode
            })
        );
      }
      const members = await collaboration.listCollaborationMembers({ cursor: 0, limit: 20 });
      const owner = members.items.find((member) => member.role === "owner");
      if (!owner) {
        throw new Error("Local collaboration activation did not expose its owner membership.");
      }
      const result = {
        selectedProjectId: selection.projectId,
        authorityProjectId: ${JSON.stringify(authorityProjectId)},
        selectedCanvasId: selection.canvasId,
        statusAfterActivation: activated.state,
        sessionPhase: collaborationStatus.session.phase,
        completeInvitationCreated: true,
        trustedScope: {
          workspaceId: matchingScopes[0].workspaceId,
          projectId: matchingScopes[0].projectId,
          canvasId: matchingScopes[0].canvasId
        },
        ownerMembership: { role: owner.role }
      };
      const serialized = JSON.stringify(result);
      if (serialized.includes("projectRoot") || serialized.includes("pw_operator_")) {
        throw new Error("Local collaboration smoke result leaked a root path or operator token.");
      }
      return result;
    })()
  `) as Promise<Record<string, unknown>>;
}

export async function runCollaborationChecks(
  window: BrowserWindow,
  reloadSmokeRenderer: Parameters<typeof runCollaborationAccessibilitySmoke>[2]
): Promise<Record<string, unknown>> {
  const liveCollaboration =
    process.env.PLANWEAVE_DESKTOP_SMOKE_COLLABORATION_SERVER_URL &&
    process.env.PLANWEAVE_DESKTOP_SMOKE_COLLABORATION_PROJECT_ID
      ? await runLiveCollaborationSmoke(window)
      : null;
  const collaborationAccessibility = liveCollaboration
    ? await runCollaborationAccessibilitySmoke(window, liveCollaboration, reloadSmokeRenderer)
    : null;
  const managementAuthorization = liveCollaboration
    ? await runManagementAuthorizationSmoke(window)
    : null;
  if (managementAuthorization)
    console.log(
      JSON.stringify({
        event: "PLANWEAVE_DESKTOP_SMOKE_STAGE",
        stage: "management-complete",
        result: managementAuthorization
      })
    );
  const managementServerSwitch = managementAuthorization
    ? await runManagementServerSwitchSmoke(window)
    : null;
  if (managementServerSwitch)
    console.log(
      JSON.stringify({
        event: "PLANWEAVE_DESKTOP_SMOKE_STAGE",
        stage: "server-switch-complete",
        result: managementServerSwitch
      })
    );
  const remoteAgentCatalog = managementServerSwitch
    ? await runRemoteAgentCatalogSmoke(window)
    : null;
  if (remoteAgentCatalog)
    console.log(
      JSON.stringify({
        event: "PLANWEAVE_DESKTOP_SMOKE_STAGE",
        stage: "remote-catalog-complete",
        result: remoteAgentCatalog
      })
    );
  return {
    liveCollaboration,
    managementAuthorization,
    managementServerSwitch,
    remoteAgentCatalog,
    collaborationAccessibility
  };
}
