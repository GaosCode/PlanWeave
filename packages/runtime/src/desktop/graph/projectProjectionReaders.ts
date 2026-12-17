import {
  assertProjectRootIdentity,
  captureProjectRootIdentity
} from "../../fs/projectRootIdentity.js";
import { sameFileIdentity } from "../../projectInstance.js";
import { resolveProjectWorkspace } from "../../project.js";
import type { PackageWorkspaceRef, ValidationIssue } from "../../types.js";
import { appendDesktopDiagnostics } from "./desktopDiagnostics.js";
import type { ProjectCanvasAggregationContext } from "./projectCanvasAggregation.js";
import {
  appendProjectProjectionDiagnostic,
  buildDesktopProjectProjection,
  captureProjectionPart
} from "./projectProjectionBuild.js";
import {
  beginDesktopProjectProjectionBuild,
  type CachedProjectProjection,
  type CanvasProjectionCacheEntry,
  captureProjectionSnapshot,
  type DesktopProjectProjection,
  type DesktopProjectProjectionContext,
  getCachedDesktopProjectProjection,
  peekCachedDesktopProjectProjection,
  projectProjectionKey,
  projectionContextCache,
  sameProjectionCanvases
} from "./projectProjectionCache.js";
import { hydrateResultsFileIndexBodies } from "./resultsFileIndex.js";
import {
  buildSearchBodyIndexForCanvas,
  buildSearchIndexFromCanvasIndexes,
  mergeSearchIndexBodies,
  type DesktopSearchIndex
} from "./searchIndexModel.js";
import {
  buildStatisticsProjectionFromIndexes,
  type DesktopStatisticsProjection
} from "./statisticsIndexModel.js";

type ProjectionCapture = {
  context: DesktopProjectProjectionContext;
  sourceCache: CachedProjectProjection;
  snapshot: CachedProjectProjection;
};

function isCurrentCapture({ context, sourceCache, snapshot }: ProjectionCapture): boolean {
  return (
    peekCachedDesktopProjectProjection(context.key) === sourceCache &&
    sameProjectionCanvases(sourceCache, snapshot)
  );
}

async function readDesktopProjectProjectionCapture(
  projectRoot: PackageWorkspaceRef
): Promise<ProjectionCapture> {
  const key = projectProjectionKey(projectRoot);
  const build = beginDesktopProjectProjectionBuild(key);
  try {
    const workspace =
      typeof projectRoot === "string" ? await resolveProjectWorkspace(projectRoot) : projectRoot;
    const identity = await captureProjectRootIdentity(workspace.workspaceRoot);
    const next = await buildDesktopProjectProjection(
      workspace,
      identity && sameFileIdentity(build.cached?.directoryIdentity, identity)
        ? build.cached
        : undefined,
      build.stageResultsCacheWrite
    );
    await assertProjectRootIdentity(workspace.workspaceRoot, identity);
    next.directoryIdentity = identity;
    build.publish(next);
    const context = { key, projection: next.projection };
    // Capture before publishing the context: cache retirement may run before the caller resumes.
    const snapshot = captureProjectionSnapshot(next);
    projectionContextCache.set(context, next);
    return { context, sourceCache: next, snapshot };
  } finally {
    build.finish();
  }
}

export async function readDesktopProjectProjectionContext(
  projectRoot: PackageWorkspaceRef
): Promise<DesktopProjectProjectionContext> {
  return (await readDesktopProjectProjectionCapture(projectRoot)).context;
}

export async function readDesktopProjectProjection(
  projectRoot: PackageWorkspaceRef
): Promise<DesktopProjectProjection> {
  return (await readDesktopProjectProjectionContext(projectRoot)).projection;
}

async function buildCanvasBodySearchIndex(input: {
  aggregation: ProjectCanvasAggregationContext;
  canvasId: string;
  entry: CanvasProjectionCacheEntry;
  diagnostics: ValidationIssue[];
}): Promise<DesktopSearchIndex> {
  if (input.entry.bodySearchIndex) {
    return input.entry.bodySearchIndex;
  }
  const entry = input.entry;
  const pending =
    entry.bodySearchIndexBuild ??
    Promise.resolve().then(async () => {
      const diagnostics: ValidationIssue[] = [];
      const hydratedResultsIndex = await captureProjectionPart(
        diagnostics,
        "search result body index hydration",
        input.canvasId,
        () => hydrateResultsFileIndexBodies(entry.resultsIndex, { cacheWrites: !entry.retired })
      );
      const { index, promptsComplete } = await captureProjectionPart(
        diagnostics,
        "body search index construction",
        input.canvasId,
        () =>
          buildSearchBodyIndexForCanvas({
            aggregation: input.aggregation,
            canvasId: input.canvasId,
            snapshot: entry.snapshot,
            resultIndex: hydratedResultsIndex
          })
      );
      for (const diagnostic of diagnostics) {
        appendProjectProjectionDiagnostic(index.diagnostics, diagnostic);
      }
      // Partial reads remain useful to these waiters but must be retried by the next request.
      if (
        !entry.retired &&
        promptsComplete &&
        hydratedResultsIndex.entries.every((result) => result.bodyLoaded || result.bodyTruncated)
      ) {
        entry.bodySearchIndex = index;
      }
      return { index, diagnostics };
    });
  if (!entry.retired) entry.bodySearchIndexBuild = pending;
  try {
    const result = await pending;
    for (const diagnostic of result.diagnostics) {
      appendProjectProjectionDiagnostic(input.diagnostics, diagnostic);
    }
    return result.index;
  } finally {
    if (entry.bodySearchIndexBuild === pending) entry.bodySearchIndexBuild = null;
  }
}

async function buildProjectSummarySearchIndex(input: {
  cached: CachedProjectProjection | undefined;
  projection: DesktopProjectProjection;
  projectRoot: string;
  diagnostics: ValidationIssue[];
}): Promise<DesktopSearchIndex> {
  if (input.cached?.searchIndex) {
    return input.cached.searchIndex;
  }
  const searchIndex = await captureProjectionPart(
    input.diagnostics,
    "summary search index construction",
    input.projectRoot,
    async () =>
      buildSearchIndexFromCanvasIndexes(
        input.projection.todoContext.aggregation.orderedCanvasIds
          .map((canvasId) => input.cached?.canvases.get(canvasId)?.searchIndex)
          .filter((index): index is DesktopSearchIndex => index !== undefined)
      )
  );
  for (const diagnostic of input.diagnostics) {
    appendProjectProjectionDiagnostic(searchIndex.diagnostics, diagnostic);
  }
  if (input.cached) {
    input.cached.searchIndex = searchIndex;
  }
  return searchIndex;
}

async function buildProjectBodySearchIndex(input: {
  cached: CachedProjectProjection;
  projection: DesktopProjectProjection;
  projectRoot: string;
  diagnostics: ValidationIssue[];
}): Promise<DesktopSearchIndex> {
  if (input.cached.bodySearchIndex) {
    return input.cached.bodySearchIndex;
  }
  const bodyIndexes: DesktopSearchIndex[] = [];
  const { orderedCanvasIds } = input.projection.todoContext.aggregation;
  for (const canvasId of orderedCanvasIds) {
    const entry = input.cached.canvases.get(canvasId);
    if (!entry) {
      continue;
    }
    bodyIndexes.push(
      await buildCanvasBodySearchIndex({
        aggregation: input.projection.todoContext.aggregation,
        canvasId,
        entry,
        diagnostics: input.diagnostics
      })
    );
  }
  const bodySearchIndex = await captureProjectionPart(
    input.diagnostics,
    "body search index construction",
    input.projectRoot,
    async () => buildSearchIndexFromCanvasIndexes(bodyIndexes)
  );
  for (const diagnostic of input.diagnostics) {
    appendProjectProjectionDiagnostic(bodySearchIndex.diagnostics, diagnostic);
  }
  if (
    bodyIndexes.length === orderedCanvasIds.length &&
    orderedCanvasIds.every((canvasId, index) => {
      const entry = input.cached.canvases.get(canvasId);
      return entry && !entry.retired && entry.bodySearchIndex === bodyIndexes[index];
    })
  ) {
    input.cached.bodySearchIndex = bodySearchIndex;
  }
  return bodySearchIndex;
}

type SearchIndexOptions = { includeBodies?: boolean; canvasId?: string | null };

export async function readDesktopProjectSearchIndex(
  projectRoot: string,
  options: SearchIndexOptions = {}
): Promise<DesktopSearchIndex> {
  const capture = await readDesktopProjectProjectionCapture(projectRoot);
  const index = await readSearchIndexFromCapture(capture, options);
  const diagnostics = [...capture.context.projection.diagnostics];
  appendDesktopDiagnostics(diagnostics, index.diagnostics);
  return { ...index, diagnostics };
}

export async function readDesktopProjectSearchIndexFromContext(
  context: DesktopProjectProjectionContext,
  options: SearchIndexOptions = {}
): Promise<DesktopSearchIndex> {
  const cached = getCachedDesktopProjectProjection(context.key);
  if (
    !cached ||
    projectionContextCache.get(context) !== cached ||
    context.projection.todoContext.aggregation.orderedCanvasIds.some(
      (canvasId) => !cached.canvases.has(canvasId)
    )
  ) {
    const refreshed = await readDesktopProjectProjectionCapture(context.projection.projectRoot);
    return readSearchIndexFromCapture(refreshed, options);
  }
  return readSearchIndexFromCapture(
    { context, sourceCache: cached, snapshot: captureProjectionSnapshot(cached) },
    options
  );
}

async function readSearchIndexFromCapture(
  capture: ProjectionCapture,
  options: SearchIndexOptions
): Promise<DesktopSearchIndex> {
  const { context, sourceCache, snapshot } = capture;
  const aggregation = context.projection.todoContext.aggregation;
  if (typeof options.canvasId === "string" && !aggregation.canvasesById.has(options.canvasId)) {
    throw new Error(`Task canvas '${options.canvasId}' does not exist.`);
  }
  // Invalidation may retire entries during I/O; this read keeps its captured projection.
  const finish = (index: DesktopSearchIndex): DesktopSearchIndex => {
    if (isCurrentCapture(capture)) {
      sourceCache.searchIndex ??= snapshot.searchIndex;
      sourceCache.bodySearchIndex ??= snapshot.bodySearchIndex;
    }
    return index;
  };
  const diagnostics = [...context.projection.diagnostics];
  const summaryIndex = await buildProjectSummarySearchIndex({
    cached: snapshot,
    projection: context.projection,
    projectRoot: context.projection.projectRoot,
    diagnostics
  });
  if (!options.includeBodies) {
    return finish(summaryIndex);
  }
  if (typeof options.canvasId === "string") {
    const entry = snapshot.canvases.get(options.canvasId);
    if (!entry) {
      throw new Error(`Project canvas '${options.canvasId}' is missing from projection cache.`);
    }
    const bodyIndex = await buildCanvasBodySearchIndex({
      aggregation,
      canvasId: options.canvasId,
      entry,
      diagnostics
    });
    const index = mergeSearchIndexBodies(summaryIndex, bodyIndex);
    for (const diagnostic of diagnostics) {
      appendProjectProjectionDiagnostic(index.diagnostics, diagnostic);
    }
    return finish(index);
  }
  const bodyIndex = await buildProjectBodySearchIndex({
    cached: snapshot,
    projection: context.projection,
    projectRoot: context.projection.projectRoot,
    diagnostics
  });
  return finish(mergeSearchIndexBodies(summaryIndex, bodyIndex));
}

export async function buildDesktopProjectStatisticsProjectionFromProjection(
  projection: DesktopProjectProjection,
  path: string
): Promise<DesktopStatisticsProjection> {
  const diagnostics = [...projection.diagnostics];
  const statisticsProjection = await captureProjectionPart(
    diagnostics,
    "statistics projection",
    path,
    async () =>
      buildStatisticsProjectionFromIndexes(projection.todoContext, projection.resultsByCanvas)
  );
  for (const diagnostic of diagnostics) {
    appendProjectProjectionDiagnostic(statisticsProjection.diagnostics, diagnostic);
  }
  return statisticsProjection;
}

export async function readDesktopProjectStatisticsProjection(
  projectRoot: string
): Promise<DesktopStatisticsProjection> {
  const capture = await readDesktopProjectProjectionCapture(projectRoot);
  if (capture.sourceCache.statisticsProjection) {
    return capture.sourceCache.statisticsProjection;
  }
  const statisticsProjection = await buildDesktopProjectStatisticsProjectionFromProjection(
    capture.context.projection,
    projectRoot
  );
  if (isCurrentCapture(capture)) {
    capture.sourceCache.statisticsProjection ??= statisticsProjection;
  }
  return statisticsProjection;
}
