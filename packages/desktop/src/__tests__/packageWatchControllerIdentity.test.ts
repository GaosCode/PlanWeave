import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { packageFileChangedChannel } from "../shared/ipcChannels";
import {
  advanceWatchTime,
  advanceWatchTimeAndSettle,
  cleanupPackageWatchTestResources,
  createDeferred,
  createWebContents,
  createWorkspace,
  emitNativeWatcherErrors,
  flushDebounce,
  forcePollingBackend,
  waitForPollAndDebounce,
  getWatchRuntimeTestDriver,
  getPackageWatchMocks,
  registerAndWatch,
  resetPackageWatchTestState,
  unwatch
} from "./support/packageWatchTestHarness";

const { fsMock, fsPromisesMock } = getPackageWatchMocks();

describe("package file watcher: controller identity", () => {
  beforeEach(() => {
    vi.resetModules();
    resetPackageWatchTestState();
  });

  afterEach(async () => {
    await cleanupPackageWatchTestResources();
  });

  it.each([
    "missing",
    "present"
  ])("tracks policy creation and replacement with an initially %s root", async (initial) => {
    const workspace = await createWorkspace();
    const dir = dirname(workspace.projectPromptFile);
    const retired = join(workspace.rootPath, "retired");
    if (initial === "missing") await rename(dir, retired);
    const first = createWebContents(1);
    await registerAndWatch(first, workspace);
    const parent = fsMock.watchers.find((w) => w.rootPath === workspace.rootPath);
    expect(parent?.options.recursive).toBe(false);
    if (!parent) throw new Error("Expected policy parent watcher");
    const stale = fsMock.watchers.find((w) => w.rootPath === dir);
    if (initial === "present") await rename(dir, retired);
    await mkdir(dir);
    await writeFile(workspace.projectPromptFile, "first");
    parent.callback("rename", "policy");
    await flushDebounce();
    expect(first.send).toHaveBeenCalledTimes(1);
    expect(first.send).toHaveBeenCalledWith(
      packageFileChangedChannel,
      expect.objectContaining({
        registrationId: "test-1",
        backendKind: "native",
        paths: ["policy/project-prompt.md"]
      })
    );
    if (stale) expect(stale.close).toHaveBeenCalledTimes(1);
    const current = fsMock.watchers
      .slice()
      .reverse()
      .find((w) => w.rootPath === dir);
    if (!current || current === stale) throw new Error("New policy directory was not registered");
    first.send.mockClear();
    stale?.callback("change", "project-prompt.md");
    parent.callback("change", "policy");
    parent.callback("rename", "cache");
    await flushDebounce();
    expect(first.send).not.toHaveBeenCalled();
    await writeFile(workspace.projectPromptFile, "second");
    current.callback("change", "project-prompt.md");
    await flushDebounce();
    expect(first.send).toHaveBeenCalledTimes(1);
    const reload = first.once.mock.calls.find(([event]) => event === "did-navigate")?.[1];
    if (!reload) throw new Error("Expected navigation subscription");
    reload();
    expect(parent.close).toHaveBeenCalledTimes(1);
    expect(current.close).toHaveBeenCalledTimes(1);
    const next = createWebContents(2);
    const other = await createWorkspace();
    await registerAndWatch(next, other);
    parent.callback("rename", "policy");
    current.callback("change", "project-prompt.md");
    await flushDebounce();
    expect(first.send).toHaveBeenCalledTimes(1);
    expect(next.send).not.toHaveBeenCalled();
    await unwatch(next, other);
    expect(getWatchRuntimeTestDriver().pendingTimerCount()).toBe(0);
  });

  it("keeps the shared poller running only for the surviving page on reload", async () => {
    forcePollingBackend();
    const workspace = await createWorkspace();
    const old = createWebContents(5);
    const live = createWebContents(6);
    await registerAndWatch(old, workspace);
    await registerAndWatch(live, workspace);
    const loaded = old.once.mock.calls.find(([name]) => name === "did-navigate");
    expect(loaded).toBeDefined();
    loaded?.[1]();
    await writeFile(join(workspace.packageDir, "manifest.json"), "one polling edit\n", "utf8");
    await waitForPollAndDebounce();
    expect(old.send).not.toHaveBeenCalled();
    expect(live.send).toHaveBeenCalledExactlyOnceWith(
      packageFileChangedChannel,
      expect.objectContaining({
        registrationId: "test-6",
        backendKind: "polling",
        paths: ["package/manifest.json"]
      })
    );
    await unwatch(live, workspace);
    expect(getWatchRuntimeTestDriver().pendingTimerCount()).toBe(0);
  });

  it("does not let a closed controller publish or install its pending poller into a replacement", async () => {
    const workspace = await createWorkspace();
    const subscriberA = createWebContents(1);

    await registerAndWatch(subscriberA, workspace);
    const nativeA = [...fsMock.watchers];
    const lateErrorHandlersA = nativeA.flatMap((watcher) => [...watcher.errorHandlers]);
    expect(nativeA.length).toBeGreaterThan(0);

    const deferredStat = createDeferred<void>();
    fsPromisesMock.state.holdStatPromise = deferredStat.promise;
    emitNativeWatcherErrors(nativeA, new Error("controller A native failure"));
    advanceWatchTime(0);

    await unwatch(subscriberA, workspace);
    for (const watcher of nativeA) {
      expect(watcher.close).toHaveBeenCalledTimes(1);
    }
    expect(getWatchRuntimeTestDriver().pendingTimerCount()).toBe(0);

    const subscriberB = createWebContents(2);
    await registerAndWatch(subscriberB, workspace);
    const nativeB = fsMock.watchers.slice(nativeA.length);
    const activeBackendCount = () =>
      [nativeA, nativeB].filter((watchers) =>
        watchers.some((watcher) => watcher.close.mock.calls.length === 0)
      ).length + (getWatchRuntimeTestDriver().pendingTimerCount() > 0 ? 1 : 0);
    expect(nativeB.length).toBeGreaterThan(0);
    for (const watcher of nativeB) {
      expect(watcher.close).not.toHaveBeenCalled();
    }
    expect(activeBackendCount()).toBe(1);

    subscriberB.send.mockClear();
    nativeA[0]?.callback("change", "nodes/T-001/prompt.md");
    for (const handler of lateErrorHandlersA) {
      handler(new Error("controller A late native failure"));
    }
    advanceWatchTime(150);
    expect(subscriberB.send).not.toHaveBeenCalled();

    await writeFile(
      join(workspace.packageDir, "nodes", "T-001", "prompt.md"),
      "changed while controller A polling bootstrap is pending\n",
      "utf8"
    );
    deferredStat.resolve();
    fsPromisesMock.state.holdStatPromise = null;
    await getWatchRuntimeTestDriver().drain();

    // A's completed polling adapter is closed instead of replacing B's active native adapter.
    expect(getWatchRuntimeTestDriver().pendingTimerCount()).toBe(0);
    for (const watcher of nativeB) {
      expect(watcher.close).not.toHaveBeenCalled();
    }
    expect(activeBackendCount()).toBe(1);
    await advanceWatchTimeAndSettle(30_000);
    await flushDebounce();
    expect(subscriberB.send).not.toHaveBeenCalled();
    expect(getWatchRuntimeTestDriver().pendingTimerCount()).toBe(0);

    nativeB[0]?.callback("change", "manifest.json");
    await flushDebounce();
    expect(subscriberB.send).toHaveBeenCalledTimes(1);
    expect(subscriberB.send).toHaveBeenCalledWith(
      packageFileChangedChannel,
      expect.objectContaining({ backendKind: "native", paths: ["package/manifest.json"] })
    );

    await unwatch(subscriberB, workspace);
    for (const watcher of nativeA) {
      expect(watcher.close).toHaveBeenCalledTimes(1);
      expect(watcher.errorHandlers).toHaveLength(0);
    }
    for (const watcher of nativeB) {
      expect(watcher.close).toHaveBeenCalledTimes(1);
      expect(watcher.errorHandlers).toHaveLength(0);
    }
    for (const subscriber of [subscriberA, subscriberB]) {
      expect(subscriber.removeListener.mock.calls).toEqual(subscriber.once.mock.calls);
      expect(subscriber.removeListener).toHaveBeenCalledTimes(2);
    }
    expect(getWatchRuntimeTestDriver().pendingTimerCount()).toBe(0);
    expect(activeBackendCount()).toBe(0);
  });
});
