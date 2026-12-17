/* @vitest-environment jsdom */

import "@testing-library/jest-dom/vitest";
import {
  humanPrincipalIdSchema,
  workspaceIdSchema
} from "@planweave-ai/collaboration-protocol/core/primitives";
import {
  exampleCommentProjection,
  exampleObserverEvent
} from "@planweave-ai/collaboration-protocol/fixtures/collaboration";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { resetCollaborationReadModelHubForTests } from "../renderer/collaboration/collaborationReadModelHub";
import { resetCommentDraftStoreForTests } from "../renderer/collaboration/commentDraftStore";
import { AppErrorBanner } from "../renderer/components/AppErrorBanner";
import { AppOverlays } from "../renderer/components/AppOverlays";
import { AppUpdateProvider } from "../renderer/components/AppUpdateProvider";
import { AppUpdateSurface } from "../renderer/components/AppUpdateSurface";
import { AppUpdateToast } from "../renderer/components/AppUpdateToast";
import { useAssigneePickerController } from "../renderer/hooks/useAssigneePickerController";
import { useCollaborationSurface } from "../renderer/hooks/useCollaborationSurface";
import { useDesktopErrorState } from "../renderer/hooks/useDesktopErrorState";
import { createTranslator } from "../renderer/i18n";
import { AppUpdateSettingsRow } from "../renderer/settings/AppUpdateSettingsRow";
import { AssigneePicker } from "../renderer/team/AssigneePicker";
import { WorkItemCollaborationPanel } from "../renderer/team/WorkItemCollaborationPanel";
import { NotificationsView } from "../renderer/views/NotificationsView";
import type { AppUpdateState } from "../shared/appUpdate";
import { available, downloaded, downloading, idle, updateBridge } from "./helpers/appUpdateFixture";
import { createApi, taskItem } from "./helpers/assigneePickerControllerFixture";
import { deferred } from "./helpers/desktopProjectFixtures";
import {
  cleanupRendererTestEnvironment,
  stubSelectLayoutApis
} from "./helpers/rendererTestEnvironment";

afterEach(cleanupRendererTestEnvironment);

describe("desktop renderer component interactions", () => {
  it.each([
    "zh-CN",
    "en"
  ] as const)("keeps the read state and items while retrying an activity failure in %s", async (language) => {
    const t = createTranslator(language);
    const retry = vi.fn().mockResolvedValue(undefined);
    const failure = {
      error: {
        kind: "timeout",
        code: "collaboration_timeout",
        message: "Technical details",
        retryable: true
      },
      pending: false,
      retry
    };
    const props = {
      notificationItems: [
        {
          id: "item-1",
          title: "Member joined",
          detail: "Alice",
          read: true,
          tone: "secondary" as const
        }
      ],
      onMarkNotificationRead: vi.fn(),
      onApplyLocalPromptConflicts: vi.fn(),
      onKeepLocalPromptConflicts: vi.fn(),
      onOpenGraph: vi.fn(),
      onReloadPromptConflicts: vi.fn(),
      refreshPackageFiles: vi.fn(),
      t
    };
    const { rerender } = render(<NotificationsView {...props} activityRecovery={failure} />);
    expect(screen.getByRole("alert")).toHaveTextContent(language === "en" ? "timed out" : "超时");
    expect(screen.queryByText("Technical details")).not.toBeInTheDocument();
    const row = screen.getByText("Alice");
    await userEvent.click(screen.getByRole("button", { name: t("activityRetry") }));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(props.refreshPackageFiles).not.toHaveBeenCalled();
    rerender(<NotificationsView {...props} activityRecovery={{ ...failure, pending: true }} />);
    expect(screen.getByRole("button", { name: t("activityLoading") })).toBeDisabled();
    expect(screen.getByText(t("read"))).toBeInTheDocument();
    rerender(<NotificationsView {...props} activityRecovery={null} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Alice")).toBe(row);
    rerender(
      <NotificationsView
        {...props}
        activityRecovery={{
          ...failure,
          error: { ...failure.error, kind: "validation", retryable: false }
        }}
      />
    );
    expect(screen.getByRole("alert")).toHaveTextContent(t("notificationActivityFailed"));
    expect(screen.queryByRole("button", { name: t("activityRetry") })).not.toBeInTheDocument();
    expect(screen.getByText("Alice")).toBe(row);
    expect(props.onMarkNotificationRead).not.toHaveBeenCalled();
  });

  it("opens only notifications carrying an authoritative navigation intent", async () => {
    const onOpenNotification = vi.fn().mockResolvedValue(undefined);
    const item = {
      id: "dirty-T-001",
      title: "Dirty prompt",
      detail: "T-001",
      tone: "secondary" as const,
      read: false,
      navigationIntent: {
        kind: "task-workspace" as const,
        target: {
          projectRoot: "/projects/demo",
          canvasId: "canvas-main",
          taskId: "T-001"
        }
      }
    };

    render(
      <NotificationsView
        notificationItems={[item]}
        onMarkNotificationRead={vi.fn()}
        onOpenNotification={onOpenNotification}
        t={createTranslator("zh-CN")}
      />
    );

    await userEvent.click(screen.getByRole("button", { name: "打开" }));
    expect(onOpenNotification).toHaveBeenCalledWith(item);
  });

  it("marks individual notifications as read from the message close button", async () => {
    const onMarkNotificationRead = vi.fn();

    render(
      <NotificationsView
        notificationItems={[
          {
            id: "latest-record:/tmp/record.json",
            title: "最新记录",
            detail: "/tmp/record.json",
            tone: "outline",
            read: false
          },
          {
            id: "dirty-T-001",
            title: "Dirty prompt",
            detail: "T-001",
            tone: "secondary",
            read: true
          }
        ]}
        onMarkNotificationRead={onMarkNotificationRead}
        t={createTranslator("zh-CN")}
      />
    );

    expect(screen.queryByRole("heading", { name: "通知" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "通知" })).toBeInTheDocument();
    expect(screen.getByText("未读")).toBeInTheDocument();
    expect(screen.getByText("已读")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "标记为已读: 最新记录" }));

    expect(onMarkNotificationRead).toHaveBeenCalledWith("latest-record:/tmp/record.json");
  });

  it("starts downloading from the update toast without installing immediately", async () => {
    const onDownload = vi.fn().mockResolvedValue(undefined);
    const onInstall = vi.fn().mockResolvedValue(undefined);

    render(
      <AppUpdateToast
        actionError={null}
        actionPending={false}
        onCheck={vi.fn().mockResolvedValue(undefined)}
        onDownload={onDownload}
        onInstall={onInstall}
        state={{
          status: "available",
          checkedAt: "2026-06-19T00:00:00.000Z",
          currentVersion: "0.1.1",
          delivery: "in-app",
          error: null,
          progress: null,
          update: { version: "0.1.2", releaseDate: null, releaseName: null },
          updatedAt: "2026-06-19T00:00:01.000Z"
        }}
        t={createTranslator("zh-CN")}
      />
    );

    expect(screen.getByTestId("app-update-toast")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "开始下载更新" }));

    expect(onDownload).toHaveBeenCalledTimes(1);
    expect(onInstall).not.toHaveBeenCalled();
  });

  it("offers GitHub Releases download when macOS delivery is not a verified signed release", async () => {
    const onDownload = vi.fn().mockResolvedValue(undefined);
    const onInstall = vi.fn().mockResolvedValue(undefined);

    render(
      <AppUpdateToast
        actionError={null}
        actionPending={false}
        onCheck={vi.fn().mockResolvedValue(undefined)}
        onDownload={onDownload}
        onInstall={onInstall}
        state={{
          status: "available",
          checkedAt: "2026-06-19T00:00:00.000Z",
          currentVersion: "0.1.1",
          delivery: "github-releases",
          error: null,
          progress: null,
          update: { version: "0.1.2", releaseDate: null, releaseName: null },
          updatedAt: "2026-06-19T00:00:01.000Z"
        }}
        t={createTranslator("en")}
      />
    );

    expect(screen.getByTestId("app-update-toast")).toBeInTheDocument();
    expect(screen.getByText(/not verified as a signed release/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start download" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Restart to install" })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Download from GitHub Releases" }));

    expect(onDownload).toHaveBeenCalledTimes(1);
    expect(onInstall).not.toHaveBeenCalled();
  });
});

const en = createTranslator("en");
const workspaceError = "Could not open workspace";

function UpdateOverlays({ settingsOpen = false }: { settingsOpen?: boolean }) {
  const { error, setError } = useDesktopErrorState();
  return (
    <AppUpdateProvider>
      <button type="button" onClick={() => setError(workspaceError)}>
        Open workspace
      </button>
      <AppOverlays setSuccessMessage={vi.fn()} successMessage={null} t={en} />
      {settingsOpen && <AppUpdateSettingsRow t={en} />}
      <AppErrorBanner message={error} onDismiss={() => setError(null)} t={en} />
    </AppUpdateProvider>
  );
}

function renderUpdateSettings(language: "en" | "zh-CN" = "en") {
  return render(<AppUpdateSettingsRow t={createTranslator(language)} />, {
    wrapper: AppUpdateProvider
  });
}

describe("App update settings", () => {
  it.each([
    { state: available, label: "Start download", command: "downloadAppUpdate" },
    {
      state: { ...available, delivery: "github-releases" } satisfies AppUpdateState,
      label: "Download from GitHub Releases",
      command: "downloadAppUpdate"
    },
    { state: downloaded, label: "Restart to install", command: "installAppUpdate" }
  ] as const)("keeps $label available after dismissing the notification", async ({
    state,
    label,
    command
  }) => {
    const bridge = updateBridge(state);
    const user = userEvent.setup();
    const content = (settingsOpen: boolean) => (
      <AppUpdateProvider>
        <AppUpdateSurface t={en} />
        {settingsOpen && <AppUpdateSettingsRow t={en} />}
      </AppUpdateProvider>
    );
    const view = render(content(false));
    const toast = await screen.findByRole("complementary");
    await user.click(within(toast).getByRole("button", { name: "Close" }));
    view.rerender(content(true));

    const action = await screen.findByRole("button", { name: label });
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
    await user.tab();
    expect(action).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(bridge[command]).toHaveBeenCalledTimes(1);

    view.rerender(content(false));
    view.rerender(content(true));
    expect(await screen.findByRole("button", { name: label })).toBeEnabled();
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
  });

  it.each([
    { state: { ...idle, status: "checking" }, label: "Checking" },
    { state: downloading, label: "Downloading update" },
    {
      state: { ...idle, status: "unsupported", error: "Only in packaged builds" },
      label: "Check for updates"
    }
  ] satisfies Array<{
    state: AppUpdateState;
    label: string;
  }>)("blocks commands while $state.status", async ({ state, label }) => {
    const bridge = updateBridge(state);
    const user = userEvent.setup();
    await act(async () => renderUpdateSettings());

    const action = screen.getByRole("button", { name: label });
    if (state.status === "unsupported") {
      expect(action).toBeDisabled();
      expect(screen.getByText(en("appUpdateUnsupported"))).toBeVisible();
    } else {
      expect(action).toHaveAttribute("aria-disabled", "true");
    }
    await user.click(action);
    expect(bridge.checkForAppUpdate).not.toHaveBeenCalled();
    expect(bridge.downloadAppUpdate).not.toHaveBeenCalled();
  });

  it("explains why checking is unavailable when the desktop bridge is missing", () => {
    vi.stubGlobal("planweaveAppUpdate", undefined);
    renderUpdateSettings();

    expect(screen.getByRole("button", { name: "Check for updates" })).toBeDisabled();
    expect(screen.getByText(/update bridge is unavailable/i)).toBeVisible();
  });

  it("offers a new check when main reports a failed update", async () => {
    const bridge = updateBridge({ ...idle, status: "error", error: "Could not reach the feed" });
    bridge.checkForAppUpdate.mockResolvedValue({ ...idle, status: "not-available" });
    const user = userEvent.setup();
    renderUpdateSettings();

    expect(await screen.findByText("Could not reach the feed")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText("PlanWeave Desktop is up to date.")).toBeVisible();
  });

  it("shows a rejected bridge action and retries the same command in Chinese", async () => {
    const bridge = updateBridge(downloaded);
    const request = Promise.withResolvers<AppUpdateState>();
    bridge.installAppUpdate.mockReturnValueOnce(request.promise);
    const user = userEvent.setup();
    renderUpdateSettings("zh-CN");

    const install = await screen.findByRole("button", { name: "重启安装" });
    await user.tab();
    await user.keyboard("{Enter}{Enter}");
    expect(install).toHaveFocus();
    expect(install).toHaveAttribute("aria-disabled", "true");
    expect(bridge.installAppUpdate).toHaveBeenCalledTimes(1);

    await act(async () => request.reject(new Error("IPC disconnected")));
    expect(screen.getByRole("alert")).toHaveTextContent("IPC disconnected");
    expect(install).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(bridge.installAppUpdate).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps subscription progress when the initial snapshot arrives late", async () => {
    const bridge = updateBridge(available);
    const snapshot = Promise.withResolvers<AppUpdateState>();
    bridge.getAppUpdateState.mockReturnValueOnce(snapshot.promise);
    renderUpdateSettings();
    act(() => bridge.publish(downloading));
    await act(async () => snapshot.resolve(idle));

    expect(screen.getByText("Downloading update · 42%")).toBeVisible();
  });

  it("keeps a downloaded update when an older action response has the same timestamp", async () => {
    const bridge = updateBridge(available);
    const action = Promise.withResolvers<AppUpdateState>();
    bridge.downloadAppUpdate.mockReturnValueOnce(action.promise);
    renderUpdateSettings();
    const download = await screen.findByRole("button", { name: "Start download" });
    download.focus();
    fireEvent.click(download);

    act(() => bridge.publish(downloading));
    expect(screen.getByRole("button", { name: "Downloading update" })).toHaveFocus();

    act(() => bridge.publish(downloaded));
    await act(async () => action.resolve({ ...downloading, updatedAt: downloaded.updatedAt }));
    expect(screen.getByRole("button", { name: "Restart to install" })).toHaveFocus();
  });

  it("clears a download failure after retrying from the notification", async () => {
    const bridge = updateBridge(available);
    bridge.downloadAppUpdate
      .mockRejectedValueOnce(new Error("IPC disconnected"))
      .mockResolvedValueOnce(downloaded);
    const user = userEvent.setup();
    render(<UpdateOverlays />);

    const toast = await screen.findByRole("complementary");
    const download = within(toast).getByRole("button", { name: "Start download" });
    await user.click(download);
    expect(within(toast).getByText(/IPC disconnected/)).toBeVisible();

    await user.click(download);
    expect(await within(toast).findByText("Update downloaded")).toBeVisible();
    expect(bridge.downloadAppUpdate).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/IPC disconnected/)).not.toBeInTheDocument();
  });

  it("retries a failed notification request from reopened settings without replacing an unrelated error", async () => {
    const bridge = updateBridge(downloaded);
    const request = Promise.withResolvers<AppUpdateState>();
    bridge.installAppUpdate.mockReturnValueOnce(request.promise);
    const user = userEvent.setup();
    const view = render(<UpdateOverlays />);
    const toast = await screen.findByRole("complementary");
    await user.click(within(toast).getByRole("button", { name: "Restart to install" }));
    await user.click(within(toast).getByRole("button", { name: "Close" }));
    view.rerender(<UpdateOverlays settingsOpen />);

    const install = screen.getByRole("button", { name: "Restart to install" });
    expect(install).toHaveAttribute("aria-disabled", "true");
    await user.click(install);
    expect(bridge.installAppUpdate).toHaveBeenCalledTimes(1);

    view.rerender(<UpdateOverlays />);
    await user.click(screen.getByRole("button", { name: "Open workspace" }));
    await act(async () => request.reject(new Error("IPC disconnected")));
    view.rerender(<UpdateOverlays settingsOpen />);
    expect(screen.getByText(`${en("appUpdateRequestFailed")} IPC disconnected`)).toBeVisible();
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Restart to install" }));
    expect(bridge.installAppUpdate).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/IPC disconnected/)).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(workspaceError);
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
  });

  it("shows a current error response when it follows a progress event", async () => {
    const bridge = updateBridge(available);
    const action = Promise.withResolvers<AppUpdateState>();
    bridge.downloadAppUpdate.mockReturnValueOnce(action.promise);
    renderUpdateSettings();
    fireEvent.click(await screen.findByRole("button", { name: "Start download" }));

    act(() => bridge.publish(downloading));
    await act(async () =>
      action.resolve({ ...downloaded, status: "error", error: "The download failed" })
    );
    expect(screen.getByText("The download failed")).toBeVisible();
    expect(screen.getByRole("button", { name: "Check for updates" })).toBeEnabled();
  });
});

describe("assignment conflicts and activity recovery", () => {
  const t = createTranslator("zh-CN");
  const binding = {
    kind: "remote",
    workspaceId: workspaceIdSchema.parse("workspace-1"),
    projectId: "project-1",
    canvasId: "canvas-1"
  } as const;
  const target = {
    kind: "human",
    humanPrincipalId: humanPrincipalIdSchema.parse("human-new")
  } as const;
  const conflict = {
    kind: "conflict",
    code: "revision_conflict",
    message: "Conflict",
    retryable: true
  };

  function notifications(surface: ReturnType<typeof useCollaborationSurface>) {
    return (
      <NotificationsView
        activityRecovery={surface.activityRecovery}
        notificationItems={[]}
        onMarkNotificationRead={vi.fn()}
        onApplyLocalPromptConflicts={vi.fn()}
        onKeepLocalPromptConflicts={vi.fn()}
        onOpenGraph={vi.fn()}
        onReloadPromptConflicts={vi.fn()}
        refreshPackageFiles={vi.fn()}
        t={t}
      />
    );
  }

  async function mount(role: "responsibility" | "reviewer", f = createApi()) {
    onTestFinished(() => resetCollaborationReadModelHubForTests(f.api));
    const mutate =
      role === "responsibility"
        ? f.updateResponsibility
        : vi.mocked(f.api.updateCollaborationReviewer);
    let picker!: ReturnType<typeof useAssigneePickerController>;
    let surface!: ReturnType<typeof useCollaborationSurface>;
    function Panel() {
      const common = { api: f.api, localProjectId: binding.projectId, t };
      surface = useCollaborationSurface({ ...common, binding, canvasId: binding.canvasId });
      picker = useAssigneePickerController({
        ...common,
        workItem: taskItem,
        authorityRole: role,
        detailsOpen: true
      });
      return (
        <>
          {picker.viewModel && (
            <AssigneePicker
              viewModel={picker.viewModel}
              query={picker.query}
              onQueryChange={picker.setQuery}
              onSelect={picker.selectTarget}
              onRetry={picker.retryLastTarget}
              onRefresh={picker.refresh}
              t={t}
            />
          )}
          {notifications(surface)}
        </>
      );
    }
    render(<Panel />);
    await waitFor(() => {
      expect(picker.authority).not.toBeNull();
      expect(picker.viewModel?.canEdit).toBe(true);
    });
    const controller = surface.controller;
    if (!controller) throw new Error("Missing controller");
    const reject = async () => {
      mutate.mockRejectedValueOnce(conflict);
      await act(async () => {
        expect(await picker.selectTarget(target)).toBe(false);
      });
      expect(screen.getByTestId("assignee-stale-actions")).toBeVisible();
      expect(picker.viewModel?.canEdit).toBe(false);
    };
    const failActivity = async (kind: "timeout" | "auth" | "forbidden") => {
      vi.mocked(f.api.listCollaborationActivity).mockRejectedValueOnce({
        kind,
        code: kind === "auth" ? "human_device_expired" : kind,
        message: kind,
        retryable: kind === "timeout"
      });
      await act(async () => {
        f.emitObserverSignal({
          type: "human.observer.event",
          profileId: "profile-1",
          projectId: binding.projectId,
          event: { ...exampleObserverEvent, kind: "activity", cursor: 1, previousCursor: 0 }
        });
      });
    };
    return { ...f, controller, mutate, reject, failActivity, current: () => picker };
  }

  for (const role of ["responsibility", "reviewer"] as const) {
    it.each([
      "refresh",
      "retry"
    ] as const)(`${role} options are enabled after one %s interrupted by an activity denial`, async (action) => {
      stubSelectLayoutApis();
      const user = userEvent.setup();
      const fixture = createApi();
      vi.mocked(fixture.api.listCollaborationEligibleAssignees).mockResolvedValue({
        workItem: taskItem,
        humans: [
          {
            projectId: binding.projectId,
            humanPrincipalId: target.humanPrincipalId,
            displayName: "宋月",
            membershipActive: true
          }
        ],
        hosts: [],
        nextHostCursor: null,
        nextHumanCursor: null
      });
      const f = await mount(role, fixture);
      const base = f.current().authority;
      if (!base) throw new Error("Missing authority");
      const current = {
        ...base,
        [role]: {
          ...base[role],
          revision: 3,
          principal: action === "retry" ? target : null,
          availability: action === "retry" ? "active" : "unassigned"
        },
        revisions: { ...base.revisions, [`${role}Revision`]: 3 }
      };
      f.getWorkAuthority.mockResolvedValue(current);
      f.mutate.mockRejectedValueOnce(conflict);
      const open = async () => {
        await user.click(screen.getByTestId("assignee-picker-trigger"));
        return screen.findByRole("option", { name: /宋月/ });
      };
      await user.click(await open());
      await waitFor(() => expect(f.current().authority?.[role].revision).toBe(3));
      await user.keyboard("{Escape}");
      const reads = f.getWorkAuthority.mock.calls.length;
      const gate = deferred<typeof current>();
      f.getWorkAuthority.mockReturnValueOnce(gate.promise);
      await user.click(screen.getByTestId(`assignee-${action}`));
      expect(f.getWorkAuthority).toHaveBeenCalledTimes(reads + 1);
      await f.failActivity("forbidden");
      expect(f.controller.getSnapshot().syncPhase).toBe("forbidden");
      await act(async () => {
        gate.resolve(current);
      });
      await waitFor(() => expect(f.controller.getSnapshot().loadingKinds).toEqual([]));
      expect(await open()).not.toHaveAttribute("aria-disabled", "true");
      expect(f.current().viewModel).toMatchObject({
        mode: "ready",
        canEdit: true,
        expectedRevision: 3
      });
      expect(screen.queryByTestId("assignee-stale-actions")).not.toBeInTheDocument();
      expect(f.controller.getSnapshot()).toMatchObject({
        syncPhase: "ready",
        lastError: null,
        observerCursor: 1
      });
      expect(Object.values(f.controller.getSnapshot().mutationsById)).toMatchObject([
        { kind: role, status: "rejected", errorCode: conflict.code }
      ]);
      expect(f.api.listCollaborationActivity).toHaveBeenCalledTimes(3);
      expect(f.mutate).toHaveBeenCalledTimes(1);
    });
    it.each([
      "refresh",
      "retry"
    ] as const)(`${role} regains editing after %s without another write`, async (action) => {
      const f = await mount(role);
      await f.reject();
      const base = f.current().authority;
      if (!base) throw new Error("Missing authority");
      const assigned = action === "retry";
      f.getWorkAuthority.mockResolvedValue({
        ...base,
        [role]: {
          ...base[role],
          revision: 3,
          principal: assigned ? target : null,
          availability: assigned ? "active" : "unassigned"
        },
        revisions: { ...base.revisions, [`${role}Revision`]: 3 }
      });
      await userEvent.click(screen.getByTestId(`assignee-${action}`));
      await waitFor(() => expect(f.current().authority?.[role].revision).toBe(3));
      expect(f.mutate).toHaveBeenCalledTimes(1);
      const snapshot = f.controller.getSnapshot();
      expect(Object.values(snapshot.mutationsById)).toMatchObject([
        { kind: role, status: "rejected", errorCode: "revision_conflict" }
      ]);
      expect(snapshot).toMatchObject({ syncPhase: "ready", lastError: null });
      expect(f.current().viewModel).toMatchObject({
        mode: "ready",
        canEdit: true,
        expectedRevision: 3
      });
      expect(screen.queryByTestId("assignee-stale-actions")).not.toBeInTheDocument();
      expect(screen.queryByTestId("assignee-action-error")).not.toBeInTheDocument();
    });
  }

  it.each([
    "denial-first",
    "timeout-first",
    "edit-offline"
  ] as const)("clears a covered comment error on the first activity retry (%s)", async (order) => {
    const user = userEvent.setup();
    const f = createApi();
    onTestFinished(() => {
      resetCollaborationReadModelHubForTests(f.api);
      resetCommentDraftStoreForTests();
    });
    const comment = {
      ...exampleCommentProjection,
      projectId: binding.projectId,
      workItem: taskItem,
      author: {
        ...exampleCommentProjection.author,
        humanPrincipalId: humanPrincipalIdSchema.parse("human-1")
      }
    };
    const list = vi.mocked(f.api.listCollaborationComments);
    list.mockResolvedValue({ items: [comment], nextCursor: null });
    const failure =
      order === "edit-offline"
        ? { kind: "offline", code: "edit_unavailable", message: "Disconnected", retryable: true }
        : { ...conflict, code: "comment_revision_conflict", retryable: false };
    vi.mocked(f.api.editCollaborationComment).mockRejectedValueOnce(failure);
    let surface!: ReturnType<typeof useCollaborationSurface>;
    function Panel({ edit }: { edit: boolean }) {
      const common = { api: f.api, localProjectId: binding.projectId, t };
      surface = useCollaborationSurface({ ...common, binding, canvasId: binding.canvasId });
      return edit ? (
        <WorkItemCollaborationPanel {...common} workItem={taskItem} commentsOnly />
      ) : (
        notifications(surface)
      );
    }
    const app = render(<Panel edit />);
    await user.click(await screen.findByTestId("comments-edit"));
    const body = screen.getByLabelText(t("commentsEditAria"));
    await user.clear(body);
    await user.type(body, "New text");
    await user.click(screen.getByTestId("comments-edit-save"));
    const controller = surface.controller;
    if (!controller) throw new Error("Missing controller");
    await waitFor(() => expect(controller.getSnapshot().lastError?.code).toBe(failure.code));
    const history = Object.values(controller.getSnapshot().mutationsById);
    expect(history).toMatchObject([
      {
        kind: "comment_edit",
        status: order === "edit-offline" ? "offline" : "rejected",
        errorCode: failure.code
      }
    ]);
    list.mockResolvedValue({ items: [{ ...comment, revision: 3 }], nextCursor: null });
    app.rerender(<Panel edit={false} />);
    expect(surface.controller).toBe(controller);
    const send = (kind: "membership" | "activity", cursor: number) =>
      act(async () => {
        f.emitObserverSignal({
          type: "human.observer.event",
          profileId: "profile-1",
          projectId: binding.projectId,
          event: { ...exampleObserverEvent, kind, cursor, previousCursor: cursor - 1 }
        });
      });
    const gate = deferred<never>();
    const deny = () =>
      act(async () => {
        gate.reject({
          kind: "forbidden",
          code: "project_forbidden",
          message: "Denied",
          retryable: false
        });
      });
    const cursor = order === "edit-offline" ? 1 : 2;
    if (order !== "edit-offline") {
      vi.mocked(f.api.listCollaborationMembers).mockReturnValueOnce(gate.promise);
      await send("membership", 1);
      if (order === "denial-first") await deny();
    }
    vi.mocked(f.api.listCollaborationActivity).mockRejectedValueOnce({
      kind: "timeout",
      code: "collaboration_timeout",
      message: "Timed out",
      retryable: true
    });
    await send("activity", cursor);
    if (order === "timeout-first") await deny();
    expect(controller.getSnapshot().lastError?.code).toBe(
      order === "edit-offline" ? "collaboration_timeout" : "project_forbidden"
    );
    await user.click(await screen.findByTestId("notification-activity-retry"));
    await waitFor(() => expect(controller.getSnapshot().loadingKinds).toEqual([]));
    expect(controller.getSnapshot()).toMatchObject({
      syncPhase: "ready",
      lastError: null,
      observerCursor: cursor
    });
    expect(Object.values(controller.getSnapshot().mutationsById)).toEqual(history);
    expect(screen.queryByTestId("notification-activity-error")).not.toBeInTheDocument();
    expect(f.api.listCollaborationActivity).toHaveBeenCalledTimes(3);
    expect(f.api.editCollaborationComment).toHaveBeenCalledTimes(1);
  });

  it.each([
    "before",
    "after"
  ] as const)("keeps the timeout alert when a write conflicts %s the activity failure", async (order) => {
    const f = await mount("responsibility");
    if (order === "before") await f.reject();
    await f.failActivity("timeout");
    if (order === "after") await f.reject();
    expect(screen.getByTestId("notification-activity-error")).toHaveTextContent("超时");
    expect(screen.getByTestId("notification-activity-retry")).toBeEnabled();
    expect(screen.getByTestId("assignee-stale-actions")).toBeVisible();
    expect(f.controller.getSnapshot().syncPhase).toBe("stale_conflict");
    await userEvent.click(screen.getByTestId("notification-activity-retry"));
    await waitFor(() =>
      expect(screen.queryByTestId("notification-activity-error")).not.toBeInTheDocument()
    );
    expect(f.api.listCollaborationActivity).toHaveBeenCalledTimes(3);
    expect(f.mutate).toHaveBeenCalledTimes(1);
  });

  it.each([
    "auth",
    "forbidden"
  ] as const)("gives a current activity %s rejection priority over a conflict", async (kind) => {
    const f = await mount("reviewer");
    await f.reject();
    await f.failActivity(kind);
    const mode = kind === "auth" ? "auth_expired" : "forbidden";
    expect(f.controller.getSnapshot().syncPhase).toBe(mode);
    expect(f.current().viewModel).toMatchObject({ mode, canEdit: false });
    expect(screen.queryByTestId("assignee-stale-actions")).not.toBeInTheDocument();
    expect(screen.queryByTestId("notification-activity-retry")).not.toBeInTheDocument();
  });

  it("unlocks the picker only after the denied item itself has been read", async () => {
    const f = await mount("reviewer");
    const denied = {
      kind: "forbidden",
      code: "work_item_forbidden",
      message: "Access denied",
      retryable: false
    };
    f.getWorkAuthority.mockRejectedValueOnce(denied);
    await act(async () => {
      await expect(f.controller.ensureWorkAuthority(taskItem)).rejects.toMatchObject(denied);
      await f.controller.ensureWorkAuthority({
        kind: "task",
        canvasId: binding.canvasId,
        taskId: "T-2"
      });
    });
    expect(f.current().viewModel).toMatchObject({ mode: "forbidden", canEdit: false });
    await act(async () => {
      await f.controller.ensureWorkAuthority(taskItem);
    });
    expect(f.current().viewModel).toMatchObject({ mode: "ready", canEdit: true });
    expect(screen.queryByTestId("assignee-mode-banner")).not.toBeInTheDocument();
  });

  it.each([
    "auth",
    "forbidden"
  ] as const)("does not write when %s arrives while a conflict retry is loading eligible members", async (kind) => {
    const f = await mount("responsibility");
    await f.reject();
    const read = await f.listEligibleAssignees({ workItem: taskItem });
    const gate = deferred<typeof read>();
    const before = f.listEligibleAssignees.mock.calls.length;
    f.listEligibleAssignees.mockReturnValueOnce(gate.promise);
    let result!: Promise<boolean>;
    act(() => {
      result = f.current().retryLastTarget();
    });
    await waitFor(() => expect(f.listEligibleAssignees).toHaveBeenCalledTimes(before + 1));
    await f.failActivity(kind);
    await act(async () => {
      gate.resolve(read);
      expect(await result).toBe(false);
    });
    expect(f.mutate).toHaveBeenCalledTimes(1);
    expect(f.current().viewModel).toMatchObject({
      mode: kind === "auth" ? "auth_expired" : "forbidden",
      canEdit: false
    });
  });
});
