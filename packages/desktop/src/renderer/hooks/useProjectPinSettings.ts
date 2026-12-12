import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import {
  legacyDesktopProjectPins,
  type BoundDesktopProjectPin,
  type DesktopProjectPin
} from "../../shared/desktopProjectPins";
import { isDesktopHomeTransitionPending } from "../desktopHomeTransition";
import { orderProjectsByPinnedIds } from "../settings";
import type { DesktopUiSettings, PersistDesktopSettings } from "../types";

type ProjectIdentity = Pick<
  DesktopProjectSummary,
  "projectId" | "kind" | "createdAt" | "rootPath" | "workspaceRoot" | "managedDirectoryIdentity"
>;

export function matchesProjectIdentity(left: ProjectIdentity, right: ProjectIdentity): boolean {
  return (
    left.projectId === right.projectId &&
    left.kind === right.kind &&
    left.createdAt === right.createdAt &&
    left.rootPath === right.rootPath &&
    left.workspaceRoot === right.workspaceRoot
  );
}

function bindPin(project: ProjectIdentity): BoundDesktopProjectPin {
  const { projectId, kind, createdAt, rootPath, workspaceRoot, managedDirectoryIdentity } = project;
  return {
    projectId,
    kind,
    createdAt,
    rootPath,
    workspaceRoot,
    managedDirectoryIdentity,
    status: "bound",
    available: true
  };
}

function managedRegistry(project: ProjectIdentity): string | null {
  if (project.kind !== "managed" || project.workspaceRoot !== project.rootPath) return null;
  const separator = Math.max(
    project.workspaceRoot.lastIndexOf("/"),
    project.workspaceRoot.lastIndexOf("\\")
  );
  return separator > 0 && project.workspaceRoot.slice(separator + 1) === project.projectId
    ? project.workspaceRoot.slice(0, separator)
    : null;
}

export function managedLineage(project: ProjectIdentity): string | null {
  const registry = managedRegistry(project);
  const identity = project.managedDirectoryIdentity;
  return registry && identity
    ? JSON.stringify([
        registry,
        project.createdAt,
        identity.dev,
        identity.ino,
        identity.birthtimeMs
      ])
    : null;
}

export function indexManagedProjects(projects: DesktopProjectSummary[]) {
  const byLineage = new Map<string, DesktopProjectSummary | null>();
  for (const project of projects) {
    const key = managedLineage(project);
    if (key) byLineage.set(key, byLineage.has(key) ? null : project);
  }
  return byLineage;
}

function matchesPin(pin: BoundDesktopProjectPin, project: ProjectIdentity): boolean {
  if (!matchesProjectIdentity(pin, project)) return false;
  if (pin.kind === "external" || !pin.managedDirectoryIdentity) return true;
  const lineage = managedLineage(pin);
  return lineage !== null && lineage === managedLineage(project);
}

function reconcilePins(
  settings: DesktopUiSettings,
  home: string,
  projects: DesktopProjectSummary[]
): DesktopProjectPin[] | undefined {
  const previous = settings.projectPins;
  const pins = previous ?? legacyDesktopProjectPins(settings.pinnedProjectIds, home);
  if (!pins?.length) return pins;
  const byId = new Map(projects.map((project) => [project.projectId, project]));
  const byLineage = indexManagedProjects(projects);
  const next = pins.map((pin) => {
    const atId = byId.get(pin.projectId);
    if (pin.status === "unbound") {
      if (pin.home !== home || !pin.awaitingCatalog) return pin;
      return atId ? bindPin(atId) : { ...pin, awaitingCatalog: false };
    }
    if (atId && matchesPin(pin, atId)) {
      if (!pin.managedDirectoryIdentity && atId.managedDirectoryIdentity) return bindPin(atId);
      return pin.available ? pin : { ...pin, available: true };
    }
    const lineage = managedLineage(pin);
    const successor = lineage ? byLineage.get(lineage) : null;
    if (successor && successor.projectId !== pin.projectId) return bindPin(successor);
    return pin.available ? { ...pin, available: false } : pin;
  });
  const identities = new Set<string>();
  const unique = next.filter((pin) => {
    const key = JSON.stringify(
      pin.status === "bound"
        ? [
            pin.status,
            pin.projectId,
            pin.kind,
            pin.createdAt,
            pin.rootPath,
            pin.workspaceRoot,
            managedLineage(pin)
          ]
        : [pin.status, pin.projectId, pin.home]
    );
    if (identities.has(key)) return false;
    identities.add(key);
    return true;
  });
  return previous &&
    unique.length === previous.length &&
    unique.every((pin, index) => pin === previous[index])
    ? previous
    : unique;
}

export type DesktopProjectPinSettings = {
  settings: Pick<DesktopUiSettings, "projectPins" | "pinnedProjectIds">;
  persist: PersistDesktopSettings;
};

type PinWrite = { promise: Promise<void>; failed: boolean };

export function useProjectPinSettings({
  home,
  projects,
  pinSettings,
  setError
}: {
  home: string;
  projects: DesktopProjectSummary[];
  pinSettings?: DesktopProjectPinSettings;
  setError: (message: string | null) => void;
}) {
  const latest = useRef<{ home: string } | null>(null);
  const settings = useRef(pinSettings);
  const catalog = useRef<DesktopProjectSummary[] | null>(null);
  const visibleProjects = useRef(projects);
  useLayoutEffect(() => {
    visibleProjects.current = projects;
  }, [projects]);
  useLayoutEffect(() => {
    settings.current = pinSettings;
  }, [pinSettings]);
  const lastWrite = useRef<PinWrite | null>(null);
  useLayoutEffect(() => {
    const scope = { home };
    latest.current = scope;
    return () => {
      latest.current = null;
      catalog.current = null;
      lastWrite.current = null;
    };
  }, [home]);

  const writePins = useCallback(
    (update: (current: DesktopUiSettings) => DesktopProjectPin[] | undefined, retry = false) => {
      const scope = latest.current;
      const isCurrent = () =>
        scope !== null && latest.current === scope && !isDesktopHomeTransitionPending();
      const persist = settings.current?.persist;
      if (!scope || !persist || !isCurrent()) return;
      let changed = false;
      const promise = persist(
        (current) => {
          if (!isCurrent() || current.planweaveHome !== scope.home) return {};
          const projectPins = update(current);
          if (!projectPins || (projectPins === current.projectPins && !retry)) return {};
          changed = true;
          return { projectPins };
        },
        undefined,
        { isCurrent, onError: setError }
      );
      if (changed) {
        const write = { promise, failed: false };
        lastWrite.current = write;
        void promise.then(
          () => {
            if (lastWrite.current === write) lastWrite.current = null;
          },
          () => {
            write.failed = true;
          }
        );
      } else {
        void promise.catch(() => undefined);
      }
    },
    [setError]
  );

  const publishProjectPinCatalog = useCallback(
    (items: DesktopProjectSummary[]) => {
      catalog.current = items;
      const binding = settings.current?.settings;
      if (!binding?.projectPins?.length && !binding?.pinnedProjectIds.length && !lastWrite.current)
        return;
      writePins(
        (current) => reconcilePins(current, current.planweaveHome, items),
        lastWrite.current?.failed
      );
    },
    [writePins]
  );

  const waitForProjectPinSave = useCallback(() => {
    const scope = latest.current;
    const isCurrent = () => latest.current === scope && !isDesktopHomeTransitionPending();
    const items = catalog.current;
    if (lastWrite.current?.failed && items) {
      lastWrite.current = null;
      writePins((current) => reconcilePins(current, current.planweaveHome, items), true);
    }
    if (!lastWrite.current) return isCurrent();
    return (async () => {
      while (isCurrent() && lastWrite.current) {
        const write = lastWrite.current;
        await write.promise;
        if (lastWrite.current === write) break;
      }
      return isCurrent();
    })();
  }, [writePins]);

  const setProjectPinned = useCallback(
    (project: DesktopProjectSummary, pinned: boolean) => {
      const items = catalog.current;
      const candidate = visibleProjects.current.find((item) =>
        matchesProjectIdentity(item, project)
      );
      if (!candidate) return;
      const candidatePin = bindPin(candidate);
      if (!matchesPin(candidatePin, project)) return;
      writePins((current) => {
        const pins = items
          ? (reconcilePins(current, current.planweaveHome, items) ?? [])
          : (current.projectPins ?? []);
        const matches = (pin: DesktopProjectPin) =>
          pin.status === "bound" && matchesPin(pin, project);
        const existing = pins.findIndex(matches);
        if (!pinned) return existing < 0 ? pins : pins.filter((pin) => !matches(pin));
        if (existing >= 0) {
          const owned = pins[existing];
          return owned.status === "bound" && !owned.available
            ? pins.map((pin, index) => (index === existing ? candidatePin : pin))
            : pins;
        }
        if (
          !candidatePin.managedDirectoryIdentity &&
          pins.some(
            (pin) =>
              pin.status === "bound" &&
              pin.managedDirectoryIdentity &&
              matchesProjectIdentity(pin, candidatePin)
          )
        ) {
          return pins;
        }
        return [...pins, candidatePin];
      });
    },
    [writePins]
  );

  const pins = pinSettings?.settings.projectPins;
  const { orderedProjects, pinnedProjectIds } = useMemo(() => {
    const byId = new Map(projects.map((project) => [project.projectId, project]));
    const pinnedProjectIds = new Set(
      pins?.flatMap((pin) => {
        if (pin.status !== "bound" || !pin.available) return [];
        const project = byId.get(pin.projectId);
        return project && matchesPin(pin, project) ? [project.projectId] : [];
      })
    );
    return {
      pinnedProjectIds,
      orderedProjects: orderProjectsByPinnedIds(projects, [...pinnedProjectIds])
    };
  }, [pins, projects]);

  return {
    orderedProjects,
    pinnedProjectIds,
    publishProjectPinCatalog,
    setProjectPinned,
    waitForProjectPinSave
  };
}
