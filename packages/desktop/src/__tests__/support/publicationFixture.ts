import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, vi } from "vitest";
import {
  getRuntimeBridgeMocks,
  resetRuntimeBridgeMocks,
  restoreRuntimeBridgeEnv
} from "./runtimeBridgeTestHarness.js";

const layoutGate = vi.hoisted(() =>
  vi.fn<(phase: "reading" | "read" | "stage" | "before" | "after") => Promise<void>>()
);
const gate = vi.hoisted(() => vi.fn<(phase: "prepared" | "published") => Promise<void>>());
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      const layout = typeof args[0] === "string" && basename(args[0]) === "layout.json";
      if (layout) await layoutGate("reading");
      const bytes = await fs.readFile(...args);
      if (layout) await layoutGate("read");
      return bytes;
    },
    mkdtemp: async (...args: Parameters<typeof fs.mkdtemp>) => {
      const directory = await fs.mkdtemp(...args);
      if (typeof args[0] === "string" && basename(args[0]).startsWith(".planweave-publication-"))
        await layoutGate("stage");
      return directory;
    },
    rename: async (...args: Parameters<typeof fs.rename>) => {
      await fs.rename(...args);
      if (typeof args[1] === "string" && basename(args[1]) === "layout.json")
        await layoutGate("after");
    },
    rm: async (...args: Parameters<typeof fs.rm>) => {
      await fs.rm(...args);
      if (typeof args[0] === "string" && basename(args[0]).startsWith(".planweave-publication-")) {
        await gate("published");
        await layoutGate("after");
      }
    },
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      await fs.writeFile(...args);
      if (typeof args[0] === "string" && basename(args[0]).startsWith(".layout.json."))
        await layoutGate("before");
      if (typeof args[0] === "string" && basename(args[0]).startsWith(".manifest.json."))
        await gate("prepared");
    }
  };
});

beforeEach(async () => {
  await resetRuntimeBridgeMocks();
  vi.doUnmock("@planweave-ai/runtime");
});
afterEach(async () => {
  gate.mockReset();
  layoutGate.mockReset();
  vi.unstubAllGlobals();
  await restoreRuntimeBridgeEnv();
});

export async function files(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const hashes: Record<string, string> = {};
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    hashes[path.slice(root.length)] = createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  }
  return hashes;
}

export function history(root: string) {
  const db = new DatabaseSync(join(root, "cache", "plangraph.sqlite"), { readOnly: true });
  try {
    return db
      .prepare("select id, undone_at is not null as undone from operation_log order by id")
      .all();
  } finally {
    db.close();
  }
}

export async function emptyWorkspace(kind: "managed" | "external") {
  const { electronMock } = getRuntimeBridgeMocks();
  const base = electronMock.userDataDir;
  const runtime = await import("@planweave-ai/runtime");
  const { registerRuntimeBridgeHandlers } = await import("../../main/runtimeBridgeHandlers");
  registerRuntimeBridgeHandlers();
  await import("../../preload/preload");
  const { bridge, desktopCanvasReference } = await import("../../renderer/bridge");
  if (!bridge) throw new Error("Missing Desktop bridge");
  const { DesktopSettingsStore } = await import("../../main/desktopSettingsStore");
  const { captureDesktopInspectorHome } = await import("../../main/desktopInspectorHome");
  const settings = new DesktopSettingsStore(join(base, "settings.json"));
  const home = captureDesktopInspectorHome();
  const source = join(base, "source");
  await mkdir(source);
  const project =
    kind === "managed"
      ? await runtime.initManagedProject("History")
      : await runtime.initOrOpenProject(source);
  const owner = projectInstanceIdentity(project);
  const root = project.workspaceRoot;
  const ref = desktopCanvasReference(project, "default");
  const workspace = await runtime.resolveTaskCanvasWorkspace(project.rootPath, "default");
  return {
    bridge,
    runtime,
    base,
    settings,
    home,
    captureDesktopInspectorHome,
    project,
    workspace,
    owner,
    root,
    ref
  };
}

export async function setup(kind: "managed" | "external") {
  const context = await emptyWorkspace(kind);
  const { runtime, workspace } = context;
  expect(
    await runtime.addTaskNode(workspace, {
      title: "Initial",
      promptMarkdown: "First body",
      blockTypes: ["implementation"],
      layoutPosition: { x: 1, y: 2 }
    })
  ).toMatchObject({ ok: true });
  return context;
}

export { gate, layoutGate };
