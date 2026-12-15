import { builtinModules } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it, vi } from "vitest";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const nodeBuiltins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);

describe("sandboxed preload bundle", () => {
  it("does not require Node builtins", async () => {
    const result = await build({
      bundle: true,
      entryPoints: [resolve(desktopRoot, "src/preload/preload.ts")],
      external: [...nodeBuiltins, "electron", "electron-liquid-glass", "node-gyp-build"],
      format: "cjs",
      logLevel: "silent",
      outfile: resolve(desktopRoot, "dist/preload/preload.js"),
      platform: "node",
      target: "node20",
      write: false
    });
    const preloadBundle = result.outputFiles.find((file) => file.path.endsWith("preload.js"));
    const requiredSpecifiers = [
      ...(preloadBundle?.text.matchAll(/require\(["']([^"']+)["']\)/g) ?? [])
    ].map((match) => match[1]);

    expect(preloadBundle).toBeDefined();
    expect(requiredSpecifiers.filter((specifier) => nodeBuiltins.has(specifier))).toEqual([]);
  });
});

it.each([
  false,
  true
])("isolates native input defaults only in background mode (%s)", async (background) => {
  class Input {
    constructor(readonly type: string) {}
  }
  const listeners = new Map<string, (event: { target: Input; preventDefault(): void }) => void>();
  const clipboard = {};
  vi.stubGlobal("navigator", { clipboard });
  vi.stubGlobal("HTMLInputElement", Input);
  vi.stubGlobal("window", { addEventListener: listeners.set.bind(listeners) });
  vi.doMock("electron", () => ({
    ipcRenderer: {},
    contextBridge: {
      exposeInMainWorld: vi.fn(),
      executeInMainWorld: ({ func }: { func(): void }) => func()
    }
  }));
  const argv = process.argv;
  try {
    if (background) process.argv = [...argv, "--planweave-background-test"];
    await import("../preload/preload");
    expect(navigator.clipboard).toBe(background ? undefined : clipboard);
    for (const [name, type, blocked] of [
      ["copy", "text", true],
      ["cut", "text", true],
      ["paste", "text", true],
      ["click", "file", true],
      ["click", "text", false],
      ["change", "file", false]
    ] as const) {
      const preventDefault = vi.fn();
      listeners.get(name)?.({ target: new Input(type), preventDefault });
      expect(preventDefault).toHaveBeenCalledTimes(background && blocked ? 1 : 0);
    }
  } finally {
    process.argv = argv;
    vi.unstubAllGlobals();
    vi.doUnmock("electron");
    vi.resetModules();
  }
});
