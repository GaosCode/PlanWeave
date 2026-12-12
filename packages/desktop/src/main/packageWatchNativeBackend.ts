import { basename, dirname } from "node:path";
import { existsSync, statSync, watch, type FSWatcher, type Stats } from "node:fs";
import {
  sameFileIdentity,
  isOrphanPromptWatchPath,
  isPackageNodesPath,
  loadPackagePromptReferenceInventory,
  normalizePackageWatchPath,
  promptWatchAliases,
  resolvePackagePromptTargets
} from "@planweave-ai/runtime";
import type { PackageWatchBackendHandle } from "./packageWatchBackend.js";
import {
  packageWatchEventPaths,
  watchAliasAncestors,
  type PackageWatchRoot,
  type TaskCanvasWorkspace,
  watchedRootsForWorkspace
} from "./packageWatchPaths.js";
import { systemWatchScheduler, type WatchScheduler, type WatchTimer } from "./watchRuntime.js";

export async function startNativePackageWatchBackend(
  workspace: TaskCanvasWorkspace,
  recordChange: (path: string) => void,
  onError?: (error: unknown) => void,
  scheduler: WatchScheduler = systemWatchScheduler
): Promise<PackageWatchBackendHandle | null> {
  const watchers = new Set<FSWatcher>();
  let closed = false;
  let references: ReadonlyMap<string, string> = new Map();
  let aliases = new Map<string, string[]>();
  let ancestors = new Map<string, Set<string>>();
  const pendingEvents = new Set<string>();
  let flushTimer: WatchTimer | undefined;
  let running = false;

  async function updateAliases(reloadManifest: boolean): Promise<void> {
    if (reloadManifest) {
      try {
        references = (await loadPackagePromptReferenceInventory(workspace)).paths;
      } catch (error) {
        console.warn(
          "PlanWeave native package watcher could not load prompt references:",
          error instanceof Error ? error.message : String(error)
        );
      }
    }
    const targets = await resolvePackagePromptTargets(workspace.packageDir, references.keys(), {
      manifestPaths: references,
      resolveWatchLinks: true
    });
    aliases = promptWatchAliases(targets);
    ancestors = watchAliasAncestors(aliases);
  }

  function notify(event: string): void {
    for (const path of packageWatchEventPaths("package", event, aliases)) recordChange(path);
    for (const child of ancestors.get(event) ?? []) recordChange(`package/${child}`);
  }

  function scheduleRebuild(): void {
    if (closed || running || flushTimer || pendingEvents.size === 0) return;
    flushTimer = scheduler.schedule(0, async () => {
      flushTimer = undefined;
      running = true;
      const events = [...pendingEvents];
      pendingEvents.clear();
      try {
        await updateAliases(events.some((name) => name === "" || name === "manifest.json"));
        if (!closed) {
          for (const event of events) {
            if (event && event !== "manifest.json") notify(event);
          }
        }
      } catch (error) {
        if (!closed) onError?.(error);
      } finally {
        running = false;
        scheduleRebuild();
      }
    });
  }

  function onChange(
    scope: PackageWatchRoot["scope"],
    eventType: string,
    filename: string | Buffer | null
  ): void {
    if (closed) return;
    if (scope === "policy") {
      for (const path of packageWatchEventPaths(scope, filename, aliases)) recordChange(path);
      return;
    }
    const name = normalizePackageWatchPath(filename?.toString() ?? "");
    notify(name);
    const manifestEvent = !name || name === "manifest.json";
    if (
      eventType === "rename" &&
      isPackageNodesPath(name) &&
      !isOrphanPromptWatchPath(name) &&
      !ancestors.has(name)
    ) {
      recordChange("package/manifest.json");
    }
    if (manifestEvent || ancestors.has(name) || (eventType === "rename" && aliases.has(name))) {
      pendingEvents.add(name);
      scheduleRebuild();
    }
  }

  function retire(watcher: FSWatcher): void {
    watchers.delete(watcher);
    watcher.removeAllListeners("error");
    watcher.close();
  }

  function watchPolicy(root: string): void {
    let directory: Stats | undefined;
    let current: FSWatcher | undefined;
    function bind(): boolean {
      const next = statSync(root, { throwIfNoEntry: false });
      if (sameFileIdentity(next, directory)) return false;
      if (current) retire(current);
      current = undefined;
      directory = next;
      if (next?.isDirectory()) {
        const child = watch(root, { recursive: false }, (event, filename) => {
          if (current === child) onChange("policy", event, filename);
        });
        current = child;
        child.on("error", (error) => {
          if (!closed && current === child) onError?.(error);
        });
        watchers.add(child);
      }
      return true;
    }
    const parent = watch(dirname(root), { recursive: false }, (_, filename) => {
      if (closed || (filename && filename.toString() !== basename(root))) return;
      try {
        if (bind()) onChange("policy", "rename", null);
      } catch (error) {
        onChange("policy", "rename", null);
        onError?.(error);
      }
    });
    watchers.add(parent);
    parent.on("error", (error) => onError?.(error));
    bind();
  }

  function close(): void {
    if (closed) return;
    closed = true;
    flushTimer?.cancel();
    pendingEvents.clear();
    for (const watcher of watchers) retire(watcher);
  }

  try {
    await updateAliases(true);
    for (const { rootPath, scope } of watchedRootsForWorkspace(workspace)) {
      if (scope === "policy") {
        watchPolicy(rootPath);
        continue;
      }
      if (!existsSync(rootPath)) return null;
      const watcher = watch(rootPath, { recursive: true }, (eventType, filename) =>
        onChange(scope, eventType, filename)
      );
      watcher.on("error", (error) => onError?.(error));
      watchers.add(watcher);
    }
  } catch {
    close();
    return null;
  }

  return { kind: "native", close };
}
