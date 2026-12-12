import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type {
  DesktopPackageFileChangeEvent,
  DesktopProjectSummary,
  DesktopWatchRegistration
} from "@planweave-ai/runtime";
import { isActiveDesktopWatchEvent } from "../../renderer/desktopWatchRegistration";
import { createDesktopBridgeMock, projectOverviewMock } from "../desktopBridgeMock";
import { deferred, projectSnapshot, successfulFileSync } from "./desktopProjectFixtures";
import { graph } from "./graphFixtures";
import {
  initialProject,
  openRename,
  RenameSidebar,
  secondProject,
  thirdProject
} from "./sidebarRenameHarness";
import type { RenameBridgeState } from "./sidebarRenameScenarios";

const original: DesktopProjectSummary = {
  ...initialProject,
  kind: "managed",
  sourceRoot: null,
  rootPath: "/tmp/sidebar-rename-test/projects/P-001",
  workspaceRoot: "/tmp/sidebar-rename-test/projects/P-001",
  managedDirectoryIdentity: { dev: 1, ino: 11, birthtimeMs: 123 }
};
const receiptTarget: DesktopProjectSummary = {
  ...original,
  projectId: "managed-intermediate",
  name: "Managed intermediate",
  rootPath: "/tmp/sidebar-rename-test/projects/managed-intermediate",
  workspaceRoot: "/tmp/sidebar-rename-test/projects/managed-intermediate"
};
const copiedTarget: DesktopProjectSummary = {
  ...receiptTarget,
  managedDirectoryIdentity: { dev: 1, ino: 22, birthtimeMs: 456 }
};
const authenticTarget: DesktopProjectSummary = {
  ...original,
  projectId: "managed-final",
  name: "Managed final",
  rootPath: "/tmp/sidebar-rename-test/projects/managed-final",
  workspaceRoot: "/tmp/sidebar-rename-test/projects/managed-final",
  activeCanvasId: "canvas-other"
};
const bReadError = "Cannot read B's active task canvas";
const catalogReadError = "EACCES: temporary catalog read failure";

export function sidebarManagedRenameIdentityScenarios(bridgeState: RenameBridgeState) {
  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  });

  it.each([
    "active",
    "snapshot"
  ] as const)("stops a continuously moving %s recovery and resumes from a healthy refresh", async (stage) => {
    let current = original;
    let moves = 0;
    let stable = false;
    const move = () => {
      const projectId = `move-${++moves}`;
      const rootPath = `/tmp/sidebar-rename-test/projects/${projectId}`;
      current = { ...original, projectId, name: projectId, rootPath, workspaceRoot: rootPath };
    };
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => [thirdProject, current]),
      renameProject: vi.fn(async () => {
        current = receiptTarget;
        return receiptTarget;
      }),
      getActiveTaskCanvasId: vi.fn(async () => {
        if (current !== original && stage === "active" && !stable && moves < 12) move();
        return current.activeCanvasId;
      }),
      getDesktopProjectSnapshot: vi.fn(async ({ projectRoot }) => {
        if (current !== original && stage === "snapshot" && !stable && moves < 12) move();
        return projectSnapshot({
          graph: { ...graph, tasks: [{ ...graph.tasks[0], title: projectRoot }] }
        });
      }),
      refreshPackageFileChanges: vi.fn(async () => successfulFileSync)
    });
    bridgeState.api = api;
    render(
      <RenameSidebar
        onError={vi.fn()}
        initialSelection={original}
        initialPinnedProjectIds={[original.projectId]}
        syncFiles
      />
    );
    const output = screen.getByTestId("rename-project-state");
    await waitFor(() => expect(output).toHaveTextContent(original.rootPath));
    const name = await openRename("project");
    await userEvent.clear(name);
    await userEvent.type(name, `${receiptTarget.name}{Enter}`);
    expect(await screen.findByRole("alert")).toHaveTextContent("Refresh projects to try again");
    expect(moves).toBeGreaterThan(1);
    expect(moves).toBeLessThan(12);
    expect(api.watchPackageFiles).toHaveBeenCalledTimes(1);
    stable = true;
    await userEvent.click(screen.getByRole("button", { name: "Refresh projects" }));
    await waitFor(() => {
      expect(output).toHaveTextContent(`"selected":"${current.projectId}"`);
      expect(output).toHaveTextContent(`"task":"${current.rootPath}"`);
      expect(output).toHaveTextContent(`"pinned":["${current.projectId}"]`);
      expect(screen.queryByRole("alert")).toBeNull();
    });
    expect(vi.mocked(api.watchPackageFiles).mock.lastCall?.[0]).toMatchObject({
      projectRoot: current.rootPath,
      workspaceRoot: current.workspaceRoot,
      canvasId: current.activeCanvasId
    });
  });

  it.each([
    "catalog before receipt",
    "receipt before catalog",
    "retry after catalog error",
    "B already open",
    "copy explicitly open",
    "no authentic project in the catalog",
    "ambiguous physical identity",
    "matching physical identity outside the registry",
    "a newer catalog while the receipt target snapshot is pending",
    "an older active canvas read without a newer catalog",
    "active read ENOENT during refresh",
    "active read stale success during refresh",
    "active read ENOENT after move",
    "active read error on a copy",
    "active read ENOENT after B failed",
    "active read error after opening the copy",
    "active read stale success after B failed",
    "active read failure without an owner",
    "active read failure with ambiguous identity",
    "active read failure on unchanged directory",
    "active read error while B opens then succeeds",
    "active read error while B opens then fails",
    "a native registration pending during replacement",
    "watch failure after ENOENT",
    "watch failure on a copy",
    "watch failure without an owner",
    "watch failure with ambiguous identity",
    "watch failure with unchanged identity",
    "watch failure while B opens then succeeds",
    "watch failure while B opens then fails",
    "watch success while B opens then succeeds",
    "watch failure after B opens",
    "watch success after B opens",
    "watch failure after explicitly opening the copy",
    "watch success after explicitly opening the copy",
    "initial snapshot failure after a move",
    "initial snapshot failure with unchanged identity",
    "final snapshot success during replacement",
    "final snapshot failure during replacement",
    "final snapshot failure with unchanged identity",
    "final snapshot success while B opens then succeeds",
    "final snapshot failure while B opens then fails",
    "a file sync pending during replacement",
    "a rejected sync after ENOENT",
    "a rejected sync after invalid manifest",
    "a rejected sync with unchanged identity",
    "a rejected sync while B opens then succeeds",
    "a rejected sync while B opens then fails",
    "a rejected sync after explicitly opening the copy",
    "a manual refresh after a completed rename and replacement",
    "a newer B navigation still reading then succeeds",
    "a newer B navigation still reading then fails"
  ] as const)("keeps a copied rename target from adopting the current selection with %s", async (order) => {
    const releaseReceipt = deferred<void>();
    const snapshotStarted = deferred<void>();
    const releaseSnapshot = deferred<void>();
    const activeRead = deferred<void>();
    const releaseActiveRead = deferred<void>();
    const pendingWatch = deferred<DesktopWatchRegistration>();
    const releaseWatch = deferred<void>();
    const pendingB = deferred<void>();
    const releaseB = deferred<void>();
    const catalogFailure = vi.fn();
    const explicitlyOpensCopy = order === "copy explicitly open";
    const ambiguous =
      order === "ambiguous physical identity" || order.endsWith("with ambiguous identity");
    const outside = order === "matching physical identity outside the registry";
    const missingActual =
      order === "no authentic project in the catalog" ||
      ambiguous ||
      outside ||
      order.endsWith("without an owner");
    const navigationPending = order.startsWith("a newer B navigation");
    const bFails = order.endsWith("then fails");
    const rejectedSnapshot = order.startsWith("initial snapshot failure");
    const snapshotPending =
      rejectedSnapshot ||
      navigationPending ||
      order === "a newer catalog while the receipt target snapshot is pending";
    const activeReadPending =
      order === "an older active canvas read without a newer catalog" ||
      order.startsWith("active read");
    const activeNavigation = order.startsWith("active read error while B opens");
    const openCopyDuringRead = order === "active read error after opening the copy";
    const afterFailedOpen = openCopyDuringRead || order.endsWith("after B failed");
    const unchanged = order.endsWith("on unchanged directory");
    const readError = "ENOENT: missing managed directory";
    const rejectedWatch = order.startsWith("watch failure");
    const nativeWatchPending =
      order === "a native registration pending during replacement" || order.startsWith("watch ");
    const watchError = "ENOENT: watchPackageFiles could not resolve project";
    const bAlreadyOpened = order.endsWith("after B opens");
    const rejectedSync = order.startsWith("a rejected sync");
    const supplemental = order.startsWith("final snapshot");
    const syncPending = rejectedSync || order === "a file sync pending during replacement";
    const missingRoot = order.endsWith("after ENOENT");
    const syncNavigation = order.includes("while B opens") && !activeNavigation;
    const openCopyDuringSync = order.endsWith("after explicitly opening the copy");
    const sameDirectory = order.endsWith("with unchanged identity");
    const syncError = missingRoot
      ? new Error("ENOENT: no such file or directory, realpath")
      : new SyntaxError("Unexpected end of JSON input");
    const completedRename = order === "a manual refresh after a completed rename and replacement";
    let requireRetry = order.startsWith("active read") && order.endsWith("during refresh");
    let activeStarted = false;
    let syncStarted = false;
    let finalRead = false;
    let genuineTitle = "Real before move";
    let targetRegistration: DesktopWatchRegistration | undefined;
    const liveRegistrations = new Set<string>();
    const listeners = new Set<(event: DesktopPackageFileChangeEvent) => void>();
    const titles = new Map([
      [original.rootPath, "Original A"],
      [copiedTarget.rootPath, "Replacement copied A"],
      [authenticTarget.rootPath, "Authentic moved A"],
      [secondProject.rootPath, "Current B"]
    ]);
    let catalog = [thirdProject, secondProject, original];
    let failNextCatalog = false;
    const api = createDesktopBridgeMock({
      getProjectOverview: projectOverviewMock(() => catalog),
      listProjects: vi.fn(async () => {
        if (failNextCatalog) {
          failNextCatalog = false;
          catalogFailure();
          throw new Error(catalogReadError);
        }
        if (completedRename && finalRead && targetRegistration) {
          pendingWatch.resolve(targetRegistration);
          await releaseWatch.promise;
        }
        return catalog;
      }),
      renameProject: vi.fn(async () => {
        await releaseReceipt.promise;
        return receiptTarget;
      }),
      getActiveTaskCanvasId: vi.fn(async (root) => {
        if (
          (navigationPending || syncNavigation || activeNavigation) &&
          root === secondProject.rootPath
        ) {
          pendingB.resolve();
          await releaseB.promise;
          if (bFails) throw new Error(bReadError);
        }
        if (
          root === secondProject.rootPath &&
          (order === "catalog before receipt" || afterFailedOpen)
        )
          throw new Error(bReadError);
        const result = catalog.find((item) => item.rootPath === root)?.activeCanvasId ?? null;
        if (activeReadPending && !activeStarted && root === receiptTarget.rootPath) {
          if (requireRetry) {
            requireRetry = false;
            throw new Error(readError);
          }
          activeStarted = true;
          activeRead.resolve();
          await releaseActiveRead.promise;
          if (order.startsWith("active read") && !order.includes("stale success"))
            throw new Error(readError);
        }
        return result;
      }),
      watchPackageFiles: vi.fn(async (registration) => {
        if (registration.projectRoot === receiptTarget.rootPath && !targetRegistration) {
          targetRegistration = registration;
          if (nativeWatchPending) {
            pendingWatch.resolve(registration);
            await releaseWatch.promise;
            if (rejectedWatch) throw new Error(watchError);
          }
        }
        liveRegistrations.add(registration.registrationId);
      }),
      unwatchPackageFiles: vi.fn(async ({ registrationId }) => {
        liveRegistrations.delete(registrationId);
      }),
      refreshPackageFileChanges: vi.fn(async ({ projectRoot }) => {
        if (
          syncPending &&
          targetRegistration &&
          projectRoot === receiptTarget.rootPath &&
          !syncStarted
        ) {
          syncStarted = true;
          pendingWatch.resolve(targetRegistration);
          await releaseWatch.promise;
          if (rejectedSync) throw syncError;
        }
        return successfulFileSync;
      }),
      getDesktopProjectSnapshot: vi.fn(async ({ projectRoot }) => {
        const title =
          projectRoot === receiptTarget.rootPath && catalog.includes(receiptTarget)
            ? genuineTitle
            : (titles.get(projectRoot) ?? "Unexpected task");
        if (snapshotPending && projectRoot === receiptTarget.rootPath) {
          snapshotStarted.resolve();
          await releaseSnapshot.promise;
          if (rejectedSnapshot) throw new Error("ENOENT: initial snapshot");
        }
        if (projectRoot === receiptTarget.rootPath && targetRegistration) {
          finalRead = true;
          if (supplemental) {
            pendingWatch.resolve(targetRegistration);
            await releaseWatch.promise;
            if (order.startsWith("final snapshot failure")) throw syncError;
          }
        }
        return projectSnapshot({
          graph: {
            ...graph,
            tasks: [{ ...graph.tasks[0], title }]
          }
        });
      }),
      onPackageFileChanged: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    });
    bridgeState.api = api;
    render(
      <RenameSidebar
        onError={vi.fn()}
        initialSelection={original}
        initialPinnedProjectIds={[original.projectId]}
        syncFiles
      />
    );
    const output = screen.getByTestId("rename-project-state");
    const refresh = screen.getByRole("button", { name: "Refresh projects" });
    await waitFor(() => expect(output).toHaveTextContent('"task":"Original A"'));
    const originalWatch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    expect(originalWatch).toMatchObject({
      projectRoot: original.rootPath,
      canvasId: "canvas-main"
    });
    const name = await openRename("project");
    await userEvent.clear(name);
    await userEvent.type(name, `${receiptTarget.name}{Enter}`);
    await waitFor(() => expect(api.renameProject).toHaveBeenCalledTimes(1));
    const catalogWithCopy = missingActual
      ? [thirdProject, secondProject, copiedTarget]
      : [thirdProject, secondProject, copiedTarget, authenticTarget];
    if (ambiguous) {
      const root = "/tmp/sidebar-rename-test/projects/duplicate";
      catalogWithCopy.push(authenticTarget, {
        ...authenticTarget,
        projectId: "duplicate",
        rootPath: root,
        workspaceRoot: root
      });
    }
    if (outside) {
      const root = "/tmp/different-home/projects/managed-final";
      catalogWithCopy.push({ ...authenticTarget, rootPath: root, workspaceRoot: root });
    }
    const startsWithGenuineTarget =
      snapshotPending ||
      activeReadPending ||
      nativeWatchPending ||
      supplemental ||
      syncPending ||
      completedRename;
    catalog = startsWithGenuineTarget
      ? [thirdProject, secondProject, receiptTarget]
      : catalogWithCopy;

    if (order === "catalog before receipt" || order === "B already open") {
      await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
      if (order === "catalog before receipt") {
        expect(await screen.findByRole("alert")).toHaveTextContent(bReadError);
        await userEvent.click(refresh);
        await screen.findByRole("button", { name: authenticTarget.name });
        await waitFor(() => expect(refresh).toBeEnabled());
        expect(output).toHaveTextContent('"task":"Original A"');
      } else {
        await waitFor(() => expect(output).toHaveTextContent('"task":"Current B"'));
      }
    }
    if (afterFailedOpen) {
      await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
      expect(await screen.findByRole("alert")).toHaveTextContent(bReadError);
    }
    if (explicitlyOpensCopy) {
      await userEvent.click(refresh);
      await userEvent.click(await screen.findByRole("button", { name: copiedTarget.name }));
      await waitFor(() => expect(output).toHaveTextContent('"task":"Replacement copied A"'));
    }
    if (order === "retry after catalog error") failNextCatalog = true;
    await act(async () => releaseReceipt.resolve());
    if (snapshotPending) {
      await act(async () => snapshotStarted.promise);
      if (navigationPending) {
        await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
        await pendingB.promise;
      }
      if (!sameDirectory) catalog = catalogWithCopy;
      if (!navigationPending && !rejectedSnapshot) await userEvent.click(refresh);
      await act(async () => releaseSnapshot.resolve());
      if (sameDirectory) {
        expect(await screen.findByRole("alert")).toHaveTextContent("ENOENT: initial snapshot");
        expect(api.watchPackageFiles).toHaveBeenCalledTimes(1);
        expect(liveRegistrations.size).toBe(0);
        return;
      }
      if (navigationPending) {
        expect(api.getDesktopProjectSnapshot).not.toHaveBeenCalledWith(
          expect.objectContaining({ projectRoot: authenticTarget.rootPath }),
          expect.anything()
        );
        await act(async () => releaseB.resolve());
        if (!bFails) {
          await waitFor(() => expect(output).toHaveTextContent('"task":"Current B"'));
          expect(output).toHaveTextContent('"ino":11');
          await userEvent.click(refresh);
        }
      }
    }
    if (activeReadPending) {
      if (order.endsWith("during refresh")) {
        expect(await screen.findByRole("alert")).toHaveTextContent(readError);
        await userEvent.click(refresh);
      }
      await act(async () => activeRead.promise);
      if (!unchanged)
        catalog = order.includes("ENOENT")
          ? [thirdProject, secondProject, authenticTarget]
          : catalogWithCopy;
      if (activeNavigation) {
        await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
        await pendingB.promise;
      }
      if (openCopyDuringRead) {
        await userEvent.click(refresh);
        await userEvent.click(await screen.findByRole("button", { name: copiedTarget.name }));
        await waitFor(() => expect(output).toHaveTextContent('"task":"Replacement copied A"'));
      }
      await act(async () => releaseActiveRead.resolve());
      if (unchanged) {
        expect(await screen.findByRole("alert")).toHaveTextContent(readError);
        expect(api.getActiveTaskCanvasId).toHaveBeenCalledTimes(1);
        return;
      }
      if (activeNavigation) {
        await act(async () => releaseB.resolve());
        if (!bFails) await waitFor(() => expect(output).toHaveTextContent('"task":"Current B"'));
      }
      if (!openCopyDuringRead)
        expect(api.getDesktopProjectSnapshot).not.toHaveBeenCalledWith(
          expect.objectContaining({ projectRoot: copiedTarget.rootPath }),
          expect.anything()
        );
    }
    let replacedWatch: DesktopWatchRegistration | undefined;
    if (completedRename) {
      replacedWatch = await pendingWatch.promise;
      const event = {
        ...replacedWatch,
        paths: ["package/manifest.json"],
        triggeredAt: "2026-12-11T00:00:00Z"
      };
      expect(isActiveDesktopWatchEvent(event)).toBe(false);
      genuineTitle = "External edit during directory check";
      act(() => {
        for (const listener of listeners) listener(event);
      });
      await act(async () => releaseWatch.resolve());
      await waitFor(() => expect(output).toHaveTextContent(`"task":"${genuineTitle}"`));
      expect(isActiveDesktopWatchEvent(event)).toBe(true);
      catalog = catalogWithCopy;
      await userEvent.click(refresh);
      await waitFor(() => expect(refresh).toBeEnabled());
    }
    if (nativeWatchPending || supplemental || syncPending) {
      replacedWatch = await pendingWatch.promise;
      if (!sameDirectory)
        catalog = missingRoot ? [thirdProject, secondProject, authenticTarget] : catalogWithCopy;
      const event = {
        ...replacedWatch,
        paths: ["package/manifest.json"],
        triggeredAt: "2026-12-11T00:00:00Z"
      };
      expect(isActiveDesktopWatchEvent(event)).toBe(false);
      if (nativeWatchPending) {
        expect(api.getDesktopProjectSnapshot).toHaveBeenCalledWith(
          expect.objectContaining({ projectRoot: receiptTarget.rootPath }),
          expect.anything()
        );
        act(() => {
          for (const listener of listeners) listener(event);
        });
      }
      expect(output).not.toHaveTextContent('"task":"Replacement copied A"');
      if (syncNavigation) {
        await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
        await pendingB.promise;
      }
      if (bAlreadyOpened) {
        await userEvent.click(screen.getByRole("button", { name: secondProject.name }));
        await waitFor(() => expect(output).toHaveTextContent('"task":"Current B"'));
      }
      if (openCopyDuringSync) {
        await userEvent.click(refresh);
        await userEvent.click(await screen.findByRole("button", { name: copiedTarget.name }));
        await waitFor(() => expect(output).toHaveTextContent('"task":"Replacement copied A"'));
      }
      await act(async () => releaseWatch.resolve());
      if (sameDirectory) {
        expect(await screen.findByRole("alert")).toHaveTextContent(
          rejectedWatch ? watchError : syncError.message
        );
        expect(api.unwatchPackageFiles).toHaveBeenCalledWith(replacedWatch);
        expect(api.watchPackageFiles).toHaveBeenCalledTimes(2);
        expect(liveRegistrations.size).toBe(0);
        return;
      }
      if (syncNavigation) {
        expect(api.getDesktopProjectSnapshot).not.toHaveBeenCalledWith(
          expect.objectContaining({ projectRoot: authenticTarget.rootPath }),
          expect.anything()
        );
        await act(async () => releaseB.resolve());
        if (bFails) expect(await screen.findByRole("alert")).toHaveTextContent(bReadError);
        else {
          await waitFor(() => expect(output).toHaveTextContent('"task":"Current B"'));
        }
      }
      if (!openCopyDuringSync)
        expect(output).not.toHaveTextContent('"task":"Replacement copied A"');
    }
    if (order === "retry after catalog error") {
      expect(catalogFailure).toHaveBeenCalledTimes(1);
      expect(output).toHaveTextContent('"task":"Original A"');
      await userEvent.click(refresh);
    }

    const intermediateReads = vi
      .mocked(api.getActiveTaskCanvasId)
      .mock.calls.filter(([root]) => root === copiedTarget.rootPath);
    expect(intermediateReads).toHaveLength(
      openCopyDuringRead || openCopyDuringSync || order.endsWith("during refresh")
        ? 2
        : explicitlyOpensCopy || startsWithGenuineTarget
          ? 1
          : 0
    );
    const selected =
      bAlreadyOpened ||
      order === "B already open" ||
      ((navigationPending || syncNavigation || activeNavigation) && !bFails)
        ? secondProject
        : explicitlyOpensCopy || openCopyDuringSync || openCopyDuringRead
          ? copiedTarget
          : missingActual
            ? null
            : authenticTarget;
    await waitFor(() => {
      expect(output).toHaveTextContent(
        missingActual ? '"pinned":[]' : `"pinned":["${authenticTarget.projectId}"]`
      );
      expect(api.unwatchPackageFiles).toHaveBeenCalledWith(originalWatch);
    });
    if (replacedWatch) {
      expect(api.unwatchPackageFiles).toHaveBeenCalledWith(replacedWatch);
      expect(isActiveDesktopWatchEvent(replacedWatch)).toBe(false);
    } else if (!explicitlyOpensCopy && !openCopyDuringRead)
      expect(api.watchPackageFiles).not.toHaveBeenCalledWith(
        expect.objectContaining({ projectRoot: copiedTarget.rootPath })
      );
    if (!selected) {
      await waitFor(() => {
        expect(output).not.toHaveTextContent('"selected":');
        expect(output).toHaveTextContent('"graph":null');
      });
      catalog = [copiedTarget, ...catalog.filter((item) => item !== copiedTarget)];
      await userEvent.click(refresh);
      await waitFor(() => expect(refresh).toBeEnabled());
      expect(output).not.toHaveTextContent('"selected":');
      expect(output).toHaveTextContent('"graph":null');
      expect(api.watchPackageFiles).toHaveBeenCalledTimes(replacedWatch ? 2 : 1);
      expect(liveRegistrations.size).toBe(0);
      return;
    }
    await waitFor(() => {
      expect(output).toHaveTextContent(`"selected":"${selected.projectId}"`);
      expect(output).toHaveTextContent(`"task":"${titles.get(selected.rootPath)}"`);
      expect(output).toHaveTextContent(`"canvas":"${selected.activeCanvasId}"`);
      expect(output).toHaveTextContent(`"pinned":["${authenticTarget.projectId}"]`);
    });
    if (selected === authenticTarget && !completedRename) {
      expect(api.getActiveTaskCanvasId).toHaveBeenCalledWith(
        authenticTarget.rootPath,
        expect.objectContaining({ managedDirectoryIdentity: original.managedDirectoryIdentity })
      );
      if (order === "a file sync pending during replacement")
        expect(
          vi
            .mocked(api.getDesktopProjectSnapshot)
            .mock.calls.filter(([ref]) => ref.projectRoot === receiptTarget.rootPath)
        ).toHaveLength(1);
    }
    expect(screen.getByRole("button", { name: selected.name })).toHaveAttribute(
      "data-variant",
      "secondary"
    );
    const currentWatch = vi.mocked(api.watchPackageFiles).mock.lastCall?.[0];
    expect(currentWatch).toMatchObject({
      projectRoot: selected.rootPath,
      workspaceRoot: selected.workspaceRoot,
      canvasId: selected.activeCanvasId
    });
    if (!currentWatch) throw new Error("Expected the effective package watcher");
    if (
      (afterFailedOpen && !openCopyDuringRead) ||
      ((syncNavigation || activeNavigation) && bFails)
    )
      expect(screen.getByRole("alert")).toHaveTextContent(bReadError);
    if (replacedWatch) {
      expect(currentWatch.registrationId).not.toBe(replacedWatch.registrationId);
    }
    expect(isActiveDesktopWatchEvent(currentWatch)).toBe(true);
    expect(api.unwatchPackageFiles).not.toHaveBeenCalledWith(currentWatch);
    expect([...liveRegistrations]).toEqual([currentWatch.registrationId]);
    titles.set(selected.rootPath, "After one external edit");
    act(() => {
      for (const listener of listeners)
        listener({
          ...currentWatch,
          paths: ["package/manifest.json"],
          triggeredAt: "2026-12-11T00:00:00Z"
        });
    });
    await waitFor(() => expect(output).toHaveTextContent('"task":"After one external edit"'));
    expect(api.selectTaskCanvas).not.toHaveBeenCalled();
  });
}
