import { realpath } from "node:fs/promises";
import { BrowserWindow } from "electron";
import {
  summarizeChromiumAccessibilityTree,
  type ChromiumAxTree
} from "../../chromiumAccessibility.js";
import { setTimeout as wait } from "node:timers/promises";
import { pressSmokeKey } from "./smokeKeyboard.js";

async function waitForCollaborationInspectorWindow(
  mainWindow: BrowserWindow
): Promise<BrowserWindow> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const inspector = BrowserWindow.getAllWindows().find((candidate) => {
      if (candidate === mainWindow || candidate.isDestroyed()) return false;
      return candidate.webContents.getURL().includes("window=block-inspector");
    });
    if (inspector) return inspector;
    await wait(50);
  }
  throw new Error("Collaboration accessibility smoke did not open the block inspector window.");
}

async function readChromiumAccessibilityTree(window: BrowserWindow): Promise<ChromiumAxTree> {
  const debuggerSession = window.webContents.debugger;
  const attachedHere = !debuggerSession.isAttached();
  if (attachedHere) debuggerSession.attach("1.3");
  try {
    return (await debuggerSession.sendCommand("Accessibility.getFullAXTree")) as ChromiumAxTree;
  } finally {
    if (attachedHere && debuggerSession.isAttached()) debuggerSession.detach();
  }
}

export async function runCollaborationAccessibilitySmoke(
  mainWindow: BrowserWindow,
  liveCollaboration: Record<string, unknown>,
  reloadSmokeRenderer: (
    window: BrowserWindow,
    options: { requireCollaborationShell: boolean }
  ) => Promise<void>
): Promise<Record<string, unknown>> {
  if (liveCollaboration.keyboardOpenedPeopleView !== true) {
    throw new Error("People keyboard action did not open the member page in Chromium.");
  }
  const waitForLocalizedPeopleLabel = async (prefix: string): Promise<string> =>
    (await mainWindow.webContents.executeJavaScript(`
      (async () => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const navigation = document.querySelector('[data-testid="sidebar-people"]');
          const label = navigation?.textContent?.trim() ?? "";
          if (label.startsWith(${JSON.stringify(prefix)})) return label;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error("Timed out waiting for localized People accessible name: " + ${JSON.stringify(prefix)});
      })()
    `)) as string;
  await mainWindow.webContents.executeJavaScript(`
    window.planweaveDesktopSettings.saveDesktopSettings({ language: "en" })
  `);
  await reloadSmokeRenderer(mainWindow, { requireCollaborationShell: true });
  const enAccessibleName = await waitForLocalizedPeopleLabel("Workspace");
  await mainWindow.webContents.executeJavaScript(`
    window.planweaveDesktopSettings.saveDesktopSettings({ language: "zh-CN" })
  `);
  await reloadSmokeRenderer(mainWindow, { requireCollaborationShell: true });
  const zhAccessibleName = await waitForLocalizedPeopleLabel("工作空间");
  const localization = {
    stableTestId: "sidebar-people",
    enAccessibleName,
    zhAccessibleName,
    enVisible: true,
    zhVisible: true
  };

  const projectRoot = process.env.PLANWEAVE_DESKTOP_SMOKE_PROJECT_ROOT;
  if (!projectRoot)
    throw new Error("PLANWEAVE_DESKTOP_SMOKE_PROJECT_ROOT is required for AX smoke.");
  const resolvedProjectRoot = await realpath(projectRoot);
  await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const projectRoot = ${JSON.stringify(resolvedProjectRoot)};
      const { projectId, kind, createdAt, rootPath, workspaceRoot, managedDirectoryIdentity, workspaceDirectoryIdentity } = await window.planweave.getProjectOverview(projectRoot);
      const expectedIdentity = { projectId, kind, createdAt, rootPath, workspaceRoot, managedDirectoryIdentity, workspaceDirectoryIdentity };
      return window.planweave.openBlockInspectorWindow({
        blockRef: "T-001#B-001",
        canvas: { projectRoot, canvasId: "default", expectedIdentity },
        language: "zh-CN"
      });
    })()
  `);
  const inspector = await waitForCollaborationInspectorWindow(mainWindow);
  await inspector.webContents.executeJavaScript(`
    new Promise((resolve, reject) => {
      let attempt = 0;
      const check = () => {
        const panel = document.querySelector('[data-testid="work-item-collaboration-panel"]');
        if (panel) {
          resolve(true);
          return;
        }
        attempt += 1;
        if (attempt >= 100) {
          reject(new Error("Inspector collaboration panel did not render."));
          return;
        }
        setTimeout(check, 50);
      };
      check();
    })
  `);

  const focusTabAndPressEnter = async (testId: string): Promise<boolean> => {
    await inspector.webContents.executeJavaScript(`
      (() => {
        const tab = document.querySelector('[data-testid="${testId}"]');
        if (!(tab instanceof HTMLElement)) throw new Error("Missing collaboration tab: ${testId}");
        tab.focus();
        return true;
      })()
    `);
    await pressSmokeKey(inspector, "Enter");
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const selected = (await inspector.webContents.executeJavaScript(`
        document.querySelector('[data-testid="${testId}"]')?.getAttribute("aria-selected") === "true"
      `)) as boolean;
      if (selected) return true;
      await wait(25);
    }
    return false;
  };

  const commentsKeyboardAction = await focusTabAndPressEnter("collaboration-tab-comments");
  if (!commentsKeyboardAction) throw new Error("Comments tab keyboard action was not reflected.");
  const commentsAx = summarizeChromiumAccessibilityTree(
    await readChromiumAccessibilityTree(inspector),
    ["评论", "Comments"],
    { allowedRoles: ["group", "region"] }
  );

  const burst = (await inspector.webContents.executeJavaScript(`
    (async () => {
      const waitFor = async (predicate, label) => {
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const value = predicate();
          if (value) return value;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error("Timed out waiting for " + label);
      };
      const collaboration = window.planweaveCollaboration;
      if (!collaboration) throw new Error("Inspector collaboration bridge is unavailable.");
      const operationScope = (await collaboration.getCollaborationStatus()).session.operationScope;
      if (!operationScope) throw new Error("Inspector verified collaboration session is unavailable.");
      const workItem = { kind: "block", canvasId: "default", blockRef: "T-001#B-001" };
      const burstSize = 12;
      const marker = "Desktop smoke bounded burst ";
      let observerEventCount = 0;
      let firstObserverEventAt = null;
      const stopObserving = collaboration.onCollaborationObserverSignal((signal) => {
        if (signal.type === "human.observer.event") {
          observerEventCount += 1;
          firstObserverEventAt ??= performance.now();
        }
      });
      const burstStartedAt = performance.now();
      await Promise.all(
        Array.from({ length: burstSize }, (_, index) =>
          collaboration.createCollaborationComment({
            operationScope,
            workItem,
            body: marker + String(index)
          })
        )
      );
      await waitFor(() => observerEventCount >= burstSize, "observer burst events");
      await waitFor(
        () => [...document.querySelectorAll('[data-testid="comments-item-body"]')].some(
          (row) => (row.textContent ?? "").includes(marker)
        ),
        "authoritative comment refresh in renderer"
      );
      const observerToRenderMs =
        firstObserverEventAt === null ? null : Math.round(performance.now() - firstObserverEventAt);
      if (observerToRenderMs === null || observerToRenderMs > 5_000) {
        throw new Error("Observer to authoritative renderer refresh exceeded 5000ms.");
      }
      const readAllComments = async () => {
        const items = [];
        let cursor;
        for (let pageIndex = 0; pageIndex < 4; pageIndex += 1) {
          const query = { operationScope, workItem, limit: 50 };
          if (cursor) query.cursor = cursor;
          const page = await collaboration.listCollaborationComments(query);
          items.push(...page.items);
          if (!page.nextCursor) break;
          cursor = page.nextCursor;
        }
        return items;
      };
      const comments = await readAllComments();
      if (comments.length < burstSize) throw new Error("Authoritative comment count was below burst size.");
      const activity = await collaboration.listCollaborationActivity({ operationScope, workItem, limit: 50 });
      const domRowCount = document.querySelectorAll('[data-testid="comments-item"]').length;
      if (domRowCount === 0 || domRowCount > 50) throw new Error("Comment DOM row bound was violated.");
      stopObserving();
      return {
        burstSize,
        authoritativeCommentCount: comments.length,
        authoritativeActivityCount: activity.items.length,
        observerEventCount,
        observerToRenderMs,
        domRowCount,
        burstDurationMs: Math.round(performance.now() - burstStartedAt),
        budgetMs: 5_000
      };
    })()
  `)) as Record<string, unknown>;

  const activityKeyboardAction = await focusTabAndPressEnter("collaboration-tab-activity");
  if (!activityKeyboardAction) throw new Error("Activity tab keyboard action was not reflected.");
  const activityAx = summarizeChromiumAccessibilityTree(
    await readChromiumAccessibilityTree(inspector),
    ["活动", "Activity"],
    { allowedRoles: ["group", "region"] }
  );
  await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const navigation = document.querySelector('[data-testid="sidebar-people"]');
      if (!(navigation instanceof HTMLElement)) throw new Error("Missing People navigation for AX smoke.");
      navigation.click();
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const membersTab = document.querySelector('[data-testid="people-section-members"]');
        if (membersTab instanceof HTMLElement) {
          membersTab.focus();
          if (document.activeElement === membersTab) return true;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("Missing members tab for AX smoke.");
    })()
  `);
  await pressSmokeKey(mainWindow, "Enter");
  await mainWindow.webContents.executeJavaScript(`
    (async () => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const tab = document.querySelector('[data-testid="people-section-members"]');
        if (tab?.getAttribute("aria-selected") === "true" && document.querySelector('[data-testid="people-panel"]')) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("Timed out opening People surface for AX smoke.");
    })()
  `);
  const peopleAx = summarizeChromiumAccessibilityTree(
    await readChromiumAccessibilityTree(mainWindow),
    ["成员", "Members"],
    { allowedRoles: ["dialog", "group", "region"] }
  );
  for (const [label, summary] of Object.entries({
    people: peopleAx,
    comments: commentsAx,
    activity: activityAx
  })) {
    if (!summary.namedRegion || !summary.liveRegion || summary.roleNamePairs === 0) {
      throw new Error(
        `Chromium accessibility tree did not expose a named live region for ${label}`
      );
    }
  }
  return {
    locale: localization,
    keyboard: {
      peopleAction: liveCollaboration.keyboardOpenedPeopleView === true,
      commentsAction: commentsKeyboardAction,
      activityAction: activityKeyboardAction
    },
    chromiumAxTree: {
      people: peopleAx,
      comments: commentsAx,
      activity: activityAx
    },
    boundedBurst: burst,
    osVoiceOverOrNvda: "not_run"
  };
}
