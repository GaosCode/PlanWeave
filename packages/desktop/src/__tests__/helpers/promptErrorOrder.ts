import { testPolicyOverlap } from "./promptPolicyOverlap";
import { act, fireEvent, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { harness, save, textbox } from "./settingsPromptHarness";
import type { ProjectPromptPolicy } from "@planweave-ai/runtime";
import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { deferred, project, projectSnapshot } from "./desktopProjectFixtures";

export function testPromptErrorOrder() {
  testPolicyOverlap();
  for (const [earlier, later] of [
    ["Project", "Policy"],
    ["Policy", "Project"],
    ["Project", "Refresh"],
    ["Refresh", "Project"],
    ["Policy", "Refresh"],
    ["Refresh", "Policy"],
    ["Global", "Project"],
    ["Project", "Global"],
    ["Global", "Refresh"],
    ["Refresh", "Global"],
    ["Global", "Policy"],
    ["Policy", "Global"]
  ] as const) {
    it.each([
      "earlier",
      "later"
    ] as const)(`keeps the latest failure for ${earlier} then ${later} when %s finishes first`, async (first) => {
      const h = await harness();
      const pending = {
        Project: deferred<never>(),
        Policy: deferred<never>(),
        Refresh: deferred<never>(),
        Global: deferred<never>()
      };
      const start = async (kind: keyof typeof pending) => {
        const promise = pending[kind].promise;
        if (kind === "Policy") {
          vi.mocked(h.bridge.updateProjectPromptPolicy).mockReturnValueOnce(promise);
          await act(async () => {
            fireEvent.click(screen.getByRole("switch", { name: "Inherit global prompt" }));
          });
          expect(h.bridge.updateProjectPromptPolicy).toHaveBeenCalledTimes(1);
        } else if (kind === "Refresh") {
          vi.mocked(h.bridge.listProjects).mockClear().mockReturnValueOnce(promise);
          await act(async () => {
            void h.current.refreshProjects();
          });
          expect(h.bridge.listProjects).toHaveBeenCalledTimes(1);
        } else {
          const update =
            kind === "Global" ? h.bridge.updateGlobalPrompt : h.bridge.updateProjectPrompt;
          vi.mocked(update).mockReturnValueOnce(promise);
          fireEvent.change(textbox(kind), { target: { value: "retry draft" } });
          await act(async () => save(kind));
          expect(update).toHaveBeenCalledTimes(1);
        }
      };
      await start(earlier);
      await start(later);
      const old = () => act(async () => pending[earlier].reject(new Error("earlier error")));
      const recent = () => act(async () => pending[later].reject(new Error("later error")));
      if (first === "earlier") {
        await old();
        expect(h.error).toBe("earlier error");
        await recent();
      } else {
        await recent();
        expect(h.error).toBe("later error");
        await old();
      }
      expect(h.error).toBe("later error");
      if (earlier === "Project" || later === "Project")
        expect(textbox("Project")).toHaveProperty("value", "retry draft");
      if (later === "Policy") {
        await act(async () => {
          fireEvent.click(screen.getByRole("switch", { name: "Inherit global prompt" }));
        });
        expect(h.current.projectPromptPolicy).toEqual({ includeGlobalPrompt: false });
      } else if (later === "Refresh") {
        vi.mocked(h.bridge.listProjects).mockResolvedValueOnce([project]);
        await act(async () => {
          await h.current.refreshProjects();
        });
        expect(h.error).toBeNull();
      } else {
        await act(async () => save(later));
        expect(
          later === "Global" ? h.current.globalPromptMarkdown : h.current.projectPromptMarkdown
        ).toBe("retry draft");
      }
    });
  }

  it("allows a newer failure after an earlier refresh clears its original warning", async () => {
    const h = await harness();
    await act(async () => {
      h.setError("original");
    });
    const refresh = deferred<(typeof project)[]>();
    const saveResult = deferred<string>();
    vi.mocked(h.bridge.listProjects).mockReturnValueOnce(refresh.promise);
    vi.mocked(h.bridge.updateProjectPrompt).mockReturnValueOnce(saveResult.promise);
    await act(async () => {
      void h.current.refreshProjects();
    });
    fireEvent.change(textbox("Project"), { target: { value: "draft" } });
    await act(async () => save("Project"));
    await act(async () => refresh.resolve([project]));
    expect(h.error).toBeNull();
    await act(async () => saveResult.reject(new Error("new save")));
    expect(h.error).toBe("new save");
  });

  for (const start of ["policy", "save"] as const)
    for (const success of ["policy", "save"] as const)
      it.each([
        "policy",
        "save"
      ] as const)(`starts with ${start}, accepts only ${success} and finishes %s first`, async (first) => {
        const h = await harness();
        const saveResult = deferred<string>();
        const policy = deferred<{ includeGlobalPrompt: boolean }>();
        vi.mocked(h.bridge.updateProjectPrompt).mockReturnValueOnce(saveResult.promise);
        vi.mocked(h.bridge.updateProjectPromptPolicy).mockReturnValueOnce(policy.promise);
        fireEvent.change(textbox("Project"), { target: { value: "draft" } });
        vi.mocked(h.bridge.readProjectPromptPolicy).mockResolvedValueOnce({
          includeGlobalPrompt: false
        });
        const toggle = () =>
          fireEvent.click(screen.getByRole("switch", { name: "Inherit global prompt" }));
        await act(async () => {
          if (start === "policy") toggle();
          save("Project");
          if (start === "save") toggle();
        });
        expect(h.bridge.updateProjectPrompt).toHaveBeenCalledOnce();
        expect(h.bridge.updateProjectPromptPolicy).toHaveBeenCalledOnce();
        const finishSave = () =>
          act(async () => {
            if (success === "save") saveResult.resolve("draft");
            else saveResult.reject(new Error("unsaved"));
          });
        const finishPolicy = () =>
          act(async () => {
            if (success === "policy") policy.resolve({ includeGlobalPrompt: false });
            else policy.reject(new Error("policy failed"));
          });
        if (first === "policy") await finishPolicy();
        await finishSave();
        if (first === "save") await finishPolicy();
        expect(h.error).toBe(success === "save" ? "policy failed" : "unsaved");
        expect(textbox("Project")).toHaveProperty("value", "draft");
        expect(h.current.projectPromptMarkdown).toBe(
          success === "save" ? "draft" : `base-${project.rootPath}`
        );
        expect(h.current.projectPromptPolicy?.includeGlobalPrompt).toBe(success !== "policy");
      });

  it("protects a navigation failure from an earlier project save", async () => {
    const h = await harness();
    const b = { ...project, projectId: "B", rootPath: "/b", workspaceRoot: "/b" };
    vi.mocked(h.bridge.listProjects).mockResolvedValueOnce([project, b]);
    await act(async () => {
      await h.current.refreshProjects();
    });
    const pending = deferred<string>();
    vi.mocked(h.bridge.updateProjectPrompt).mockReturnValueOnce(pending.promise);
    fireEvent.change(textbox("Project"), { target: { value: "draft" } });
    await act(async () => save("Project"));
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockRejectedValueOnce(new Error("navigation"));
    await h.openFromCatalog(b.projectId);
    expect(h.error).toBe("navigation");
    await act(async () => pending.reject(new Error("stale save")));
    expect(h.error).toBe("navigation");
  });
  for (const initial of [true, false]) {
    it.each([
      "commit",
      "external",
      "policy only",
      "reject",
      "newer error"
    ] as const)(`reconciles a policy toggle from ${initial} across an intervening prompt snapshot and %s`, async (outcome) => {
      const h = await harness();
      const refresh = async (includeGlobalPrompt: boolean) => {
        vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
          projectSnapshot({
            projectPromptMarkdown: "external body",
            projectPromptPolicy: { includeGlobalPrompt }
          })
        );
        await act(async () => h.current.refreshProjectDerivedState({ includePrompt: true }));
      };
      await refresh(initial);
      const toggle = screen.getByRole("switch", { name: "Inherit global prompt" });
      const pending = deferred<ProjectPromptPolicy>();
      vi.mocked(h.bridge.updateProjectPromptPolicy).mockReturnValueOnce(pending.promise);
      fireEvent.click(toggle);
      const identity = projectInstanceIdentity(project);
      expect(h.bridge.updateProjectPromptPolicy).toHaveBeenCalledExactlyOnceWith(
        project.rootPath,
        { includeGlobalPrompt: !initial },
        identity
      );
      if (outcome !== "policy only") await refresh(initial);
      expect(toggle.getAttribute("aria-checked")).toBe(String(initial));
      const target = outcome === "commit" ? !initial : initial;
      const read = vi
        .mocked(h.bridge.readProjectPromptPolicy)
        .mockResolvedValueOnce({ includeGlobalPrompt: target });
      if (outcome === "newer error") act(() => h.setError("newer"));
      await act(async () => {
        if (outcome === "reject" || outcome === "newer error")
          pending.reject(new Error("policy invalid"));
        else pending.resolve({ includeGlobalPrompt: !initial });
      });
      expect(h.error).toBe(
        outcome === "reject" ? "policy invalid" : outcome === "newer error" ? "newer" : null
      );
      expect(toggle.getAttribute("aria-checked")).toBe(String(target));
      expect(h.current.projectPromptMarkdown).toBe("external body");
      if (outcome !== "newer error" && outcome !== "reject")
        expect(read).toHaveBeenCalledExactlyOnceWith(project.rootPath, identity);
      else expect(read).not.toHaveBeenCalled();
    });
  }

  for (const successor of ["snapshot", "toggle", "roundtrip", "none"] as const) {
    it.each([
      "resolve",
      "reject"
    ])(`guards policy confirmation after ${successor} on %s`, async (outcome) => {
      const h = await harness();
      const pending = deferred<ProjectPromptPolicy>();
      const read = deferred<ProjectPromptPolicy>();
      vi.mocked(h.bridge.updateProjectPromptPolicy).mockReturnValueOnce(pending.promise);
      vi.mocked(h.bridge.readProjectPromptPolicy).mockReturnValueOnce(read.promise);
      const write = h.current.updateProjectPromptPolicy({ includeGlobalPrompt: false });
      await act(async () => h.current.refreshProjectDerivedState({ includePrompt: true }));
      await act(async () => pending.resolve({ includeGlobalPrompt: false }));
      expect(h.bridge.readProjectPromptPolicy).toHaveBeenCalledOnce();
      await act(async () => {
        if (successor === "snapshot")
          await h.current.refreshProjectDerivedState({ includePrompt: true });
        if (successor === "toggle")
          await h.current.updateProjectPromptPolicy({ includeGlobalPrompt: true });
        if (successor === "roundtrip") {
          await h.current.loadProject({
            ...project,
            projectId: "B",
            rootPath: "/b",
            workspaceRoot: "/b"
          });
          await h.current.loadProject(project);
        }
        if (outcome === "resolve") read.resolve({ includeGlobalPrompt: false });
        else read.reject(new Error("confirmation failed"));
        await write;
      });
      expect(h.current.projectPromptPolicy?.includeGlobalPrompt).toBe(
        successor !== "none" || outcome === "reject"
      );
      expect(h.error).toBe(
        successor === "none" && outcome === "reject" ? "confirmation failed" : null
      );
    });
  }

  const owner = {
    ...project,
    workspaceDirectoryIdentity: { dev: 1, ino: 11, birthtimeMs: 100 }
  };
  const other = {
    ...project,
    projectId: "other",
    rootPath: "/other",
    workspaceRoot: "/other",
    workspaceDirectoryIdentity: { dev: 1, ino: 22, birthtimeMs: 200 }
  };
  const replacement = {
    ...owner,
    workspaceDirectoryIdentity: { ...owner.workspaceDirectoryIdentity, ino: 33 }
  };
  for (const initial of [true, false]) {
    it.each([
      "roundtrip",
      "canvas",
      "other write",
      "loading",
      "failure",
      "replacement",
      "home",
      "other"
    ] as const)(`reconciles a detached policy write from ${initial} after %s`, async (route) => {
      const h = await harness();
      const initialSnapshot = projectSnapshot({
        projectPromptPolicy: { includeGlobalPrompt: initial },
        projectPromptMarkdown: "body"
      });
      vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValue(initialSnapshot);
      await act(async () => h.current.loadProject(owner));
      const pending = deferred<ProjectPromptPolicy>();
      vi.mocked(h.bridge.updateProjectPromptPolicy).mockReturnValueOnce(pending.promise);
      const write = h.current.updateProjectPromptPolicy({ includeGlobalPrompt: !initial });
      const read = vi.mocked(h.bridge.readProjectPromptPolicy);
      let loading: Promise<void> | undefined;
      const delayed = deferred<typeof initialSnapshot>();
      if (route === "canvas") await act(async () => h.current.loadProject(owner, "second"));
      else {
        await act(async () => h.current.loadProject(other));
        if (route === "other write")
          await act(async () =>
            h.current.updateProjectPromptPolicy({ includeGlobalPrompt: initial })
          );
        if (route === "home") h.setHome("another-home");
        if (route === "loading") {
          vi.mocked(h.bridge.getDesktopProjectSnapshot).mockReturnValueOnce(delayed.promise);
          await act(async () => {
            loading = h.current.loadProject(owner);
          });
        } else if (route !== "other")
          await act(async () =>
            h.current.loadProject(route === "replacement" ? replacement : owner)
          );
      }
      read.mockClear().mockResolvedValueOnce({ includeGlobalPrompt: !initial });
      act(() => h.setError("current session"));
      await act(async () => {
        if (route === "failure") pending.reject(new Error("retired failure"));
        else pending.resolve({ includeGlobalPrompt: !initial });
        await write;
        delayed.resolve(initialSnapshot);
        await loading;
      });
      const follow = ["roundtrip", "canvas", "loading", "other write"].includes(route);
      if (follow)
        expect(read).toHaveBeenCalledExactlyOnceWith(
          owner.rootPath,
          projectInstanceIdentity(owner)
        );
      else expect(read).not.toHaveBeenCalled();
      expect(h.current.projectPromptPolicy?.includeGlobalPrompt).toBe(follow ? !initial : initial);
      expect(h.error).toBe("current session");
    });
  }

  it.each([
    "resolve",
    "reject"
  ] as const)("retires a roundtrip policy confirmation on a later toggle (%s)", async (outcome) => {
    const h = await harness();
    await act(async () => h.current.loadProject(owner));
    const pending = deferred<ProjectPromptPolicy>();
    const read = deferred<ProjectPromptPolicy>();
    vi.mocked(h.bridge.updateProjectPromptPolicy).mockReturnValueOnce(pending.promise);
    vi.mocked(h.bridge.readProjectPromptPolicy).mockReturnValueOnce(read.promise);
    const write = h.current.updateProjectPromptPolicy({ includeGlobalPrompt: false });
    await act(async () => h.current.loadProject(other));
    await act(async () => h.current.loadProject(owner));
    await act(async () => pending.resolve({ includeGlobalPrompt: false }));
    expect(h.bridge.readProjectPromptPolicy).toHaveBeenCalledOnce();
    await act(async () => h.current.updateProjectPromptPolicy({ includeGlobalPrompt: true }));
    await act(async () => {
      if (outcome === "resolve") read.resolve({ includeGlobalPrompt: false });
      else read.reject(new Error("old read"));
      await write;
    });
    expect(h.current.projectPromptPolicy?.includeGlobalPrompt).toBe(true);
    expect(h.error).toBeNull();
  });
}
