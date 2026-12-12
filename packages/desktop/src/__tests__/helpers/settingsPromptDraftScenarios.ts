import { act, fireEvent, screen, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { usePromptDraft } from "../../renderer/hooks/usePromptDraft";
import { project, projectSnapshot, deferred } from "./desktopProjectFixtures";
import { harness, save, textbox } from "./settingsPromptHarness";

const initial = "First line\r\nSecond line\r\n";
const visible = initial.replaceAll("\r\n", "\n");
const change = (value: string) => fireEvent.change(textbox("Project"), { target: { value } });
function withdraw(key: string, value: string) {
  const box = textbox("Project");
  fireEvent.keyDown(box, key === "Backspace" ? { key } : { key: "z", metaKey: true });
  fireEvent.input(box, {
    target: { value },
    inputType: key === "Backspace" ? "deleteContentBackward" : "historyUndo"
  });
}

export function testPromptDraftScenarios() {
  it.each([
    "Backspace",
    "Meta+Z"
  ])("follows a new confirmation when %s restores the original edit baseline", async (key) => {
    const h = await harness();
    await h.publishProjectBody(initial);
    change(`${visible}x`);
    await h.publishProjectBody("Updated externally");
    expect(textbox("Project")).toHaveValue(`${visible}x`);
    withdraw(key, visible);
    expect(textbox("Project")).toHaveValue("Updated externally");
    await act(async () => save("Project"));
    expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
  });

  for (const target of ["project", "canvas"]) {
    for (const when of ["immediately", "after confirmation"]) {
      it.each([
        "Backspace",
        "Meta+Z"
      ])(`does not save ${when} on a ${target} change after %s`, async (key) => {
        const h = await harness();
        const next =
          target === "canvas"
            ? project
            : {
                ...project,
                projectId: "other",
                rootPath: "/tmp/other",
                workspaceRoot: "/home/projects/other"
              };
        const write = deferred<string>();
        const read = deferred<ReturnType<typeof projectSnapshot>>();
        h.promptFiles.set(next.rootPath, initial);
        vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(write.promise);
        vi.mocked(h.bridge.getDesktopProjectSnapshot).mockClear().mockReturnValueOnce(read.promise);
        let opening!: Promise<void>;
        act(() => {
          opening =
            target === "canvas"
              ? h.current.openProject(next, "second")
              : h.current.loadProject(next);
        });
        if (target === "canvas") expect(h.bridge.getDesktopProjectSnapshot).not.toHaveBeenCalled();
        expect(textbox("Project")).toHaveValue("");
        change("x");
        withdraw(key, "");
        if (when === "immediately") save("Project");
        expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
        await act(async () => {
          write.resolve("second");
          read.resolve(projectSnapshot({ projectPromptMarkdown: initial }));
          await opening;
        });
        expect(textbox("Project")).toHaveValue(visible);
        if (when === "after confirmation") save("Project");
        expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
        expect(h.promptFiles.get(next.rootPath)).toBe(initial);
      });
    }
  }

  it("does not dispatch a captured save after a later edit or after its draft has been withdrawn", async () => {
    const update = vi.fn(async (_text: string) => true);
    const { result } = renderHook(() => usePromptDraft("owner", initial, update));
    act(() => result.current.edit("earlier"));
    const old = result.current.save;
    act(() => result.current.edit("newer"));
    await act(async () => {
      expect(await old()).toBe(false);
    });
    const newer = result.current.save;
    act(() => result.current.edit(visible));
    await act(async () => {
      expect(await newer()).toBe(false);
    });
    expect(update).not.toHaveBeenCalled();
    expect(result.current.dirty).toBe(false);
  });

  it("rejects a submitted callback after matching confirmations have retired that draft", async () => {
    const update = vi.fn(async (_text: string) => true);
    const { result, rerender } = renderHook(
      (value: string) => usePromptDraft("owner", value, update),
      { initialProps: "original" }
    );
    act(() => result.current.edit("pending"));
    const old = result.current.save;
    rerender("pending");
    rerender("original");
    expect(result.current.dirty).toBe(false);
    await act(async () => {
      expect(await old()).toBe(false);
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("never displays the previous Global Prompt in the first render of another Home", async () => {
    const frames: string[] = [];
    const h = await harness("old global", () => {
      const editor = screen.queryByRole<HTMLTextAreaElement>("textbox", { name: "Global Prompt" });
      if (editor) frames.push(editor.value);
    });
    const next = deferred<string>();
    vi.mocked(h.bridge.readGlobalPrompt).mockReturnValueOnce(next.promise);
    frames.length = 0;
    h.setHome("other-home");
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((value) => value === "")).toBe(true);
    await act(async () => next.resolve("next global"));
    expect(textbox("Global")).toHaveValue("next global");
  });

  it("shows the active submission and preserves a later edit after the write finishes", async () => {
    const h = await harness();
    const write = deferred<string>();
    vi.mocked(h.bridge.updateProjectPrompt).mockReturnValueOnce(write.promise);
    change("submitted");
    save("Project");
    const button = screen.getByRole("button", { name: "Save Project Prompt" });
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveTextContent("Saving");
    change("submitted ");
    await act(async () => write.resolve("submitted"));
    expect(textbox("Project")).toHaveValue("submitted ");
    expect(button).toBeEnabled();
    await act(async () => save("Project"));
    expect(h.promptFiles.get(project.rootPath)).toBe("submitted ");
  });
}
