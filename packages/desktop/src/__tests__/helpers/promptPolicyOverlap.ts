import { act } from "@testing-library/react";
import type { ProjectPromptPolicy } from "@planweave-ai/runtime";
import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { expect, it, vi } from "vitest";
import { deferred, project, projectSnapshot } from "./desktopProjectFixtures";
import { harness } from "./settingsPromptHarness";

const owner = { ...project, workspaceDirectoryIdentity: { dev: 1, ino: 7, birthtimeMs: 11 } };
const other = {
  ...owner,
  projectId: "other",
  rootPath: "/other",
  workspaceRoot: "/other",
  workspaceDirectoryIdentity: { dev: 1, ino: 8, birthtimeMs: 20 }
};

async function mount(initial: boolean) {
  const h = await harness();
  const policy = { includeGlobalPrompt: initial };
  vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValue(
    projectSnapshot({
      projectPromptMarkdown: "current",
      projectPromptPolicy: policy
    })
  );
  await act(async () => h.current.loadProject(owner));
  let disk = policy;
  const read = vi.mocked(h.bridge.readProjectPromptPolicy).mockImplementation(async () => disk);
  const start = (value: boolean) => {
    const pending = deferred<ProjectPromptPolicy>();
    vi.mocked(h.bridge.updateProjectPromptPolicy).mockReturnValueOnce(pending.promise);
    const result = h.current.updateProjectPromptPolicy({ includeGlobalPrompt: value });
    return {
      result,
      commit() {
        disk = { includeGlobalPrompt: value };
      },
      release() {
        pending.resolve({ includeGlobalPrompt: value });
      },
      finish(error?: string) {
        return act(async () => {
          if (error) pending.reject(new Error(error));
          else pending.resolve({ includeGlobalPrompt: value });
          await result;
        });
      }
    };
  };
  return { h, start, read, disk: () => disk };
}

export function testPolicyOverlap() {
  for (const initial of [true, false]) {
    for (const pair of [
      "both committed",
      "first failed",
      "second failed",
      "both failed"
    ] as const) {
      it.each([
        "older",
        "newer"
      ] as const)(`checks policy after ${pair} from ${initial}, %s response first`, async (first) => {
        const { h, start, read, disk } = await mount(initial);
        const a = start(!initial),
          b = start(!initial);
        const aFailed = pair === "first failed" || pair === "both failed";
        const bFailed = pair === "second failed" || pair === "both failed";
        if (!aFailed) a.commit();
        if (!bFailed) b.commit();
        const finishA = () => a.finish(aFailed ? "old failure" : undefined);
        const finishB = () => b.finish(bFailed ? "new failure" : undefined);
        if (first === "older") await finishA();
        await finishB();
        if (first === "newer") await finishA();
        expect(h.error).toBe(bFailed ? "new failure" : null);
        expect(h.current.projectPromptPolicy).toEqual(disk());
        if (!aFailed || !bFailed)
          expect(read).toHaveBeenCalledWith(owner.rootPath, projectInstanceIdentity(owner));
        else expect(read).not.toHaveBeenCalled();
        expect(h.bridge.updateProjectPromptPolicy).toHaveBeenCalledTimes(2);
      });
    }
    it.each([
      "intent",
      "reverse"
    ] as const)(`follows actual commits from ${initial} in %s order despite a late first response`, async (order) => {
      const { h, start, disk } = await mount(initial);
      const a = start(!initial),
        b = start(initial);
      if (order === "intent") a.commit();
      b.commit();
      await b.finish();
      if (order === "reverse") a.commit();
      await a.finish();
      expect(h.current.projectPromptPolicy).toEqual(disk());
      expect(h.error).toBeNull();
    });

    it.each([
      "late read",
      "external",
      "read failure",
      "newer error"
    ] as const)(`retains a needed check when a failed toggle interrupts a read from ${initial}, %s`, async (route) => {
      const { h, start, read, disk } = await mount(initial);
      const delayed = deferred<ProjectPromptPolicy>();
      read.mockReturnValueOnce(delayed.promise);
      const a = start(!initial);
      a.commit();
      await act(async () => {
        a.release();
      });
      expect(read).toHaveBeenCalledOnce();
      const b = start(!initial);
      if (route === "external") read.mockResolvedValueOnce({ includeGlobalPrompt: initial });
      if (route === "read failure") read.mockRejectedValueOnce(new Error("read failure"));
      if (route === "newer error") act(() => h.setError("newer error"));
      await b.finish("write failure");
      expect(read).toHaveBeenCalledTimes(2);
      await act(async () => {
        delayed.resolve({ includeGlobalPrompt: route === "external" ? !initial : initial });
        await a.result;
      });
      expect(h.error).toBe(route === "newer error" ? "newer error" : "write failure");
      expect(h.current.projectPromptPolicy).toEqual(
        route === "external" || route === "read failure" ? { includeGlobalPrompt: initial } : disk()
      );
    });
  }

  it.each([
    "return",
    "replacement",
    "home",
    "other",
    "external"
  ] as const)("revalidates overlapped commits in the correct session after %s", async (route) => {
    const { h, start, read } = await mount(true);
    const a = start(false);
    a.commit();
    const b = start(false);
    await b.finish("latest failure");
    if (route !== "external") {
      await act(async () => h.current.loadProject(other));
      if (route === "home") h.setHome("new home");
      if (route !== "other")
        await act(async () =>
          h.current.loadProject(
            route === "replacement"
              ? {
                  ...owner,
                  workspaceDirectoryIdentity: { ...owner.workspaceDirectoryIdentity, ino: 55 }
                }
              : owner
          )
        );
    } else read.mockResolvedValueOnce({ includeGlobalPrompt: true });
    const error = h.error;
    await a.finish();
    expect(read).toHaveBeenCalledTimes(route === "return" || route === "external" ? 1 : 0);
    expect(h.current.projectPromptPolicy?.includeGlobalPrompt).toBe(route !== "return");
    expect(h.error).toBe(error);
  });

  for (const initial of [true, false]) {
    it.each([
      "late success",
      "late failure",
      "healthy",
      "new error",
      "snapshot",
      "new write",
      "navigation",
      "retry after other error"
    ] as const)(`reports the current confirmation independently of which policy write started it from ${initial}: %s`, async (route) => {
      const { h, start, read, disk } = await mount(initial);
      const first = start(!initial);
      first.commit();
      const second = start(!initial);
      second.commit();
      const stale = deferred<ProjectPromptPolicy>();
      const current = deferred<ProjectPromptPolicy>();
      read.mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise);
      await act(async () => {
        second.release();
      });
      expect(read).toHaveBeenCalledOnce();
      await act(async () => {
        first.release();
      });
      expect(read).toHaveBeenCalledTimes(2);
      if (route === "new error") act(() => h.setError("foreground failure"));
      if (route === "snapshot")
        await act(async () => h.current.refreshProjectDerivedState({ includePrompt: true }));
      if (route === "navigation") await act(async () => h.current.loadProject(other));
      if (route === "new write") {
        const newer = start(initial);
        newer.commit();
        await newer.finish();
      }
      const unavailable = ["late success", "late failure", "retry after other error"].includes(
        route
      );
      await act(async () => {
        if (route === "healthy") current.resolve(disk());
        else current.reject(new Error("latest check failed"));
        await first.result;
      });
      const expected =
        route === "new error" ? "foreground failure" : unavailable ? "latest check failed" : null;
      expect(h.error).toBe(expected);
      await act(async () => {
        if (route === "late success") stale.resolve(disk());
        else stale.reject(new Error("superseded read"));
        await second.result;
      });
      expect(h.error).toBe(expected);
      expect(h.current.projectPromptPolicy?.includeGlobalPrompt).toBe(
        route === "healthy" ? !initial : initial
      );
      if (unavailable) {
        if (route === "retry after other error") act(() => h.setError("new error"));
        const retry = start(!initial);
        retry.commit();
        await retry.finish();
        expect(h.current.projectPromptPolicy).toEqual(disk());
        expect(h.error).toBe(route === "retry after other error" ? "new error" : null);
      }
    });
  }

  it("does not replace a newer real write failure when the older commit's confirmation fails", async () => {
    const { h, start, read } = await mount(true);
    const first = start(false);
    first.commit();
    const second = start(false);
    await second.finish("new write failed");
    read.mockRejectedValueOnce(new Error("read failed"));
    await first.finish();
    expect(read).toHaveBeenCalledOnce();
    expect(h.error).toBe("new write failed");
  });

  it("replaces the previous read diagnosis when the newest confirmation fails too", async () => {
    const { h, start, read } = await mount(true);
    const first = start(false);
    first.commit();
    const second = start(false);
    second.commit();
    read
      .mockRejectedValueOnce(new Error("earlier check"))
      .mockRejectedValueOnce(new Error("current check"));
    await second.finish();
    expect(h.error).toBe("earlier check");
    await first.finish();
    expect(h.error).toBe("current check");
  });

  it.each([
    "none",
    "before",
    "during"
  ])("reports a new session's unavailable policy after a retired write fails, current error %s", async (newer) => {
    const { h, start, read } = await mount(true);
    const first = start(false);
    first.commit();
    const second = start(false);
    await act(async () => h.current.loadProject(other));
    await act(async () => h.current.loadProject(owner));
    await second.finish("retired failure");
    expect(h.error).toBeNull();
    if (newer === "before") act(() => h.setError("current failure"));
    const check = deferred<ProjectPromptPolicy>();
    read.mockReturnValueOnce(check.promise);
    await act(async () => first.release());
    expect(read).toHaveBeenCalledOnce();
    if (newer === "during") act(() => h.setError("current failure"));
    await act(async () => {
      check.reject(new Error("current read failed"));
      await first.result;
    });
    expect(h.error).toBe(newer === "none" ? "current read failed" : "current failure");
  });
}
