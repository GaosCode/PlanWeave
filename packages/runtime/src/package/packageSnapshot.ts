import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  PACKAGE_SNAPSHOT_MAX_FILE_BYTES,
  PACKAGE_SNAPSHOT_MAX_PROMPT_DIGESTS,
  PACKAGE_SNAPSHOT_MAX_SOURCE_REVISION_LENGTH,
  PACKAGE_SNAPSHOT_MAX_TOTAL_BYTES
} from "@planweave-ai/collaboration-protocol/core/limits";
import {
  packageSnapshotDigestManifestSchema,
  type PackageSnapshotDigestManifest
} from "@planweave-ai/collaboration-protocol/content/snapshot";
import type { PackageWorkspaceRef, ProjectWorkspace } from "../types.js";
import { loadPackage, resolvePackageWorkspace } from "./loadPackage.js";
import { resolvePackagePath } from "./resolvePackagePath.js";
import { resolveTaskCanvasWorkspace } from "../desktop/canvasApi.js";
import { ImportTransaction } from "./importTransaction.js";
import { importTransactionIdentityDigest } from "./importTransactionContent.js";
import { manifestSchema } from "../schema/manifest.js";
import { packageFingerprintFromContent } from "../plangraph/hash.js";
import { assertCanvasReplayWriteAllowed } from "../plangraph/sqlite/projectGraphHistoryAdmission.js";
import { withCurrentProjectWorkspace } from "../project.js";
import { withPackageFileConsistency } from "./packageFileConsistency.js";
import {
  manifestPromptContentMembers,
  manifestPromptMarkdownByPath
} from "./promptContentMembers.js";
import {
  readSnapshotMember,
  sameSnapshotFile,
  snapshotConflict,
  verifySnapshotMembers
} from "./packageSnapshotRead.js";

const sourceRevisionSchema = z
  .string()
  .trim()
  .min(1)
  .max(PACKAGE_SNAPSHOT_MAX_SOURCE_REVISION_LENGTH)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);

export type PackageSnapshotFile = {
  path: string;
  content: string;
  digestSha256: string;
  sizeBytes: number;
};

export type CapturedPackageSnapshot = {
  sourceRevision: string;
  digestManifest: PackageSnapshotDigestManifest;
  files: PackageSnapshotFile[];
};

export type CapturePackageSnapshotResult = {
  snapshot: CapturedPackageSnapshot;
  resolvedPackageDir: string;
};

export function packageSnapshotSourceRevision(
  digestManifestInput: PackageSnapshotDigestManifest
): string {
  const digestManifest = packageSnapshotDigestManifestSchema.parse(digestManifestInput);
  return sourceRevisionSchema.parse(
    `snapshot:${createHash("sha256").update(JSON.stringify(digestManifest)).digest("hex")}`
  );
}

/** Graph identity is derived from the captured closure, never from a later disk read. */
export function packageSnapshotGraphFingerprint(snapshot: CapturedPackageSnapshot): string {
  const manifestFile = snapshot.files.find((file) => file.path === "manifest.json");
  if (!manifestFile) throw new Error("package_snapshot_manifest_missing");
  const manifest = manifestSchema.parse(JSON.parse(manifestFile.content));
  return packageFingerprintFromContent(
    manifest,
    manifestPromptMarkdownByPath(
      manifest,
      new Map(
        snapshot.files
          .filter((file) => file.path !== "manifest.json")
          .map((file) => [file.path, file.content])
      )
    )
  );
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function boundedUtf8(bytes: Uint8Array, path: string): string {
  if (bytes.byteLength > PACKAGE_SNAPSHOT_MAX_FILE_BYTES) {
    throw new Error(`package_snapshot_file_too_large:${path}`);
  }
  const content = Buffer.from(bytes).toString("utf8");
  if (!Buffer.from(content, "utf8").equals(bytes)) throw new Error("package_snapshot_invalid_utf8");
  return content;
}

function referencedPromptPaths(
  manifest: Awaited<ReturnType<typeof loadPackage>>["manifest"]
): string[] {
  const paths = new Set(manifestPromptContentMembers(manifest).keys());
  if (paths.size > PACKAGE_SNAPSHOT_MAX_PROMPT_DIGESTS) {
    throw new Error("package_snapshot_prompt_count_exceeded");
  }
  return [...paths].sort((left, right) => left.localeCompare(right));
}

export async function capturePackageSnapshot(input: {
  projectRoot: PackageWorkspaceRef;
  canvasId?: string | null;
}): Promise<CapturePackageSnapshotResult> {
  const projectRoot = input.canvasId
    ? await resolveTaskCanvasWorkspace(String(input.projectRoot), input.canvasId)
    : input.projectRoot;
  const workspace = await resolvePackageWorkspace(projectRoot);
  return withPackageFileConsistency([workspace.packageDir], () => readPackageSnapshot(workspace));
}

export async function readPackageSnapshot(
  workspace: ProjectWorkspace
): Promise<CapturePackageSnapshotResult> {
  const rootBefore = await stat(workspace.packageDir, { bigint: true });
  const manifestRead = await readSnapshotMember(
    workspace.packageDir,
    "manifest.json",
    PACKAGE_SNAPSHOT_MAX_TOTAL_BYTES
  );
  const manifest = manifestSchema.parse(
    JSON.parse(boundedUtf8(manifestRead.bytes, "manifest.json"))
  );
  const paths = ["manifest.json", ...referencedPromptPaths(manifest)];
  const files: PackageSnapshotFile[] = [];
  const members = [];
  let totalBytes = 0;
  for (const path of paths) {
    const member =
      path === "manifest.json"
        ? manifestRead
        : await readSnapshotMember(
            workspace.packageDir,
            path,
            PACKAGE_SNAPSHOT_MAX_TOTAL_BYTES - totalBytes
          );
    members.push(member);
    const bytes = member.bytes;
    totalBytes += bytes.byteLength;
    if (totalBytes > PACKAGE_SNAPSHOT_MAX_TOTAL_BYTES) {
      throw new Error("package_snapshot_total_bytes_exceeded");
    }
    const content = boundedUtf8(bytes, path);
    files.push({ path, content, digestSha256: digest(bytes), sizeBytes: bytes.byteLength });
  }
  await verifySnapshotMembers(workspace.packageDir, members);
  if (!sameSnapshotFile(rootBefore, await stat(workspace.packageDir, { bigint: true })))
    throw snapshotConflict("directory");
  const manifestFile = files[0];
  if (!manifestFile) throw new Error("package_snapshot_manifest_missing");
  const prompts = files.slice(1).map((file) => ({
    path: file.path,
    digest: { digestSha256: file.digestSha256, sizeBytes: file.sizeBytes }
  }));
  const digestManifest = packageSnapshotDigestManifestSchema.parse({
    manifest: {
      digestSha256: manifestFile.digestSha256,
      sizeBytes: manifestFile.sizeBytes
    },
    prompts,
    totalBytes
  });
  const sourceRevision = packageSnapshotSourceRevision(digestManifest);
  return {
    snapshot: { sourceRevision, digestManifest, files },
    resolvedPackageDir: workspace.packageDir
  };
}

export async function restorePackageSnapshot(input: {
  projectRoot: PackageWorkspaceRef;
  canvasId?: string | null;
  expectedPackageDir?: string;
  snapshot: CapturedPackageSnapshot;
  beforeCommit?: () => Promise<void> | void;
  assertCommitAuthorized?: () => undefined;
}): Promise<void> {
  const snapshot = input.snapshot;
  sourceRevisionSchema.parse(snapshot.sourceRevision);
  packageSnapshotDigestManifestSchema.parse(snapshot.digestManifest);
  const projectRoot = input.canvasId
    ? await resolveTaskCanvasWorkspace(String(input.projectRoot), input.canvasId)
    : input.projectRoot;
  const workspace = await resolvePackageWorkspace(projectRoot);
  if (input.expectedPackageDir !== undefined && workspace.packageDir !== input.expectedPackageDir)
    throw new Error("runtime_package_location_mismatch");
  const expected = new Map<string, { digestSha256: string; sizeBytes: number }>([
    ["manifest.json", snapshot.digestManifest.manifest],
    ...snapshot.digestManifest.prompts.map((prompt) => [prompt.path, prompt.digest] as const)
  ]);
  if (snapshot.files.length !== expected.size)
    throw new Error("package_snapshot_file_set_mismatch");
  const files = new Map<string, Buffer>();
  for (const file of snapshot.files) {
    if (files.has(file.path)) throw new Error("package_snapshot_file_set_mismatch");
    const metadata = expected.get(file.path);
    if (
      !metadata ||
      file.sizeBytes !== metadata.sizeBytes ||
      file.digestSha256 !== metadata.digestSha256
    ) {
      throw new Error(`package_snapshot_digest_mismatch:${file.path}`);
    }
    const bytes = Buffer.from(file.content, "utf8");
    if (bytes.byteLength !== metadata.sizeBytes || digest(bytes) !== metadata.digestSha256) {
      throw new Error(`package_snapshot_digest_mismatch:${file.path}`);
    }
    files.set(file.path, bytes);
  }
  const withRestoreTarget = <T>(useTarget: () => Promise<T>): Promise<T> =>
    withCurrentProjectWorkspace(workspace, () =>
      withPackageFileConsistency([workspace.packageDir], async () => {
        await assertCanvasReplayWriteAllowed(workspace);
        return useTarget();
      })
    );
  const restore = async () => {
    await mkdir(dirname(workspace.packageDir), { recursive: true });
    const staging = await mkdtemp(join(dirname(workspace.packageDir), ".planweave-snapshot-"));
    let transaction: ImportTransaction | undefined;
    try {
      transaction = await ImportTransaction.create({ workspaceRoot: workspace.workspaceRoot });
      await cp(workspace.packageDir, staging, { recursive: true, force: true });
      for (const [path, bytes] of files) {
        const target = await resolvePackagePath(staging, path, { forWrite: true });
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes);
      }
      await loadPackage({
        ...workspace,
        packageDir: staging,
        manifestFile: join(staging, "manifest.json")
      });
      input.assertCommitAuthorized?.();
      await transaction.replacePath(workspace.packageDir, staging);
      await transaction.commit();
    } catch (error) {
      const failures = [error];
      try {
        await transaction?.rollback();
      } catch (failure) {
        failures.push(failure);
      }
      try {
        await rm(staging, { recursive: true, force: true });
      } catch (failure) {
        failures.push(failure);
      }
      if (failures.length > 1)
        throw new AggregateError(failures, "package_snapshot_restore_failed");
      throw error;
    }
  };
  if (!input.beforeCommit) {
    await withRestoreTarget(restore);
    return;
  }
  const manifest = files.get("manifest.json");
  if (!manifest) throw new Error("package_snapshot_manifest_missing");
  manifestSchema.parse(JSON.parse(manifest.toString("utf8")));
  const source = await withRestoreTarget(() =>
    importTransactionIdentityDigest(workspace.packageDir)
  );
  await input.beforeCommit();
  await withRestoreTarget(async () => {
    const current = await importTransactionIdentityDigest(workspace.packageDir).catch((error) => {
      throw snapshotConflict("directory", error);
    });
    if (source !== current) throw snapshotConflict("directory");
    await restore();
  });
}
