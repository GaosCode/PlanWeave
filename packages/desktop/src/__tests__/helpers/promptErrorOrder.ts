import { act, fireEvent, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { harness, save, textbox } from "./settingsPromptHarness";
import { deferred, project } from "./desktopProjectFixtures";

export function testPromptErrorOrder() {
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
}
