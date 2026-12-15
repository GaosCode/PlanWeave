import { readdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { optionalStat } from "../fs/optionalFile.js";
import {
  hasImportTransactionJournals,
  ImportTransaction,
  readImportTransactionRecoverySummary,
  readImportTransactionRecoveryTargets
} from "./importTransaction.js";
import {
  importTransactionWorkspaceLockPath,
  withImportTransactionLock,
  withImportTransactionReadAdmission
} from "./importTransactionLock.js";

export type PendingImportTransaction = {
  transactionId: string;
  recoveryRoot: string;
  createdAt: string;
  operationCount: number;
  phases: string[];
};

function packageImportRecoveryRoot(workspaceRoot: string): string {
  return join(resolve(workspaceRoot), "desktop", "recovery", "package-import");
}

async function listRecoveryTransactionIds(recoveryRoot: string): Promise<string[]> {
  const stat = await optionalStat(recoveryRoot);
  if (stat === null) {
    return [];
  }
  if (!stat.isDirectory()) {
    throw new Error(`Import recovery root '${recoveryRoot}' is not a directory.`);
  }
  const entries = await readdir(recoveryRoot, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
}

/** Snapshot all active and committed targets without recovering or cleaning any journal. */
export async function listImportTransactionRecoveryTargets(
  workspaceRoot: string
): Promise<string[]> {
  const root = resolve(workspaceRoot);
  return withImportTransactionReadAdmission([root], [], async () => {
    const ids = await listRecoveryTransactionIds(packageImportRecoveryRoot(root));
    const targets = await Promise.all(
      ids.map((transactionId) =>
        withImportTransactionLock(root, transactionId, async () => {
          if ((await optionalStat(join(packageImportRecoveryRoot(root), transactionId))) === null)
            return [];
          return readImportTransactionRecoveryTargets({ workspaceRoot: root, transactionId });
        })
      )
    );
    return targets.flat();
  });
}

function targetsBelongToProject(targets: readonly string[], projectRoot: string): boolean {
  return (
    targets.includes(resolve(projectRoot)) &&
    targets.every((target) => {
      const path = relative(resolve(projectRoot), resolve(target));
      return path === "" || (!path.startsWith("..") && !isAbsolute(path));
    })
  );
}

export async function listPendingImportTransactions(
  workspaceRoot: string,
  options?: { targetRoot: string }
): Promise<PendingImportTransaction[]> {
  const resolvedWorkspaceRoot = resolve(workspaceRoot);
  const admission = await importTransactionWorkspaceLockPath(resolvedWorkspaceRoot);
  if (
    !(await optionalStat(admission)) &&
    !(await hasImportTransactionJournals(resolvedWorkspaceRoot, [])) &&
    admission === (await importTransactionWorkspaceLockPath(resolvedWorkspaceRoot)) &&
    !(await optionalStat(admission))
  ) {
    return [];
  }
  const entries = await withImportTransactionReadAdmission(
    [resolvedWorkspaceRoot],
    [],
    async () => {
      const transactionIds = await listRecoveryTransactionIds(
        packageImportRecoveryRoot(resolvedWorkspaceRoot)
      );
      return Promise.all(
        transactionIds.map((transactionId) =>
          withImportTransactionLock(resolvedWorkspaceRoot, transactionId, async () => {
            const root = join(packageImportRecoveryRoot(resolvedWorkspaceRoot), transactionId);
            if ((await optionalStat(root)) === null) return null;
            const summary = await readImportTransactionRecoverySummary({
              workspaceRoot: resolvedWorkspaceRoot,
              transactionId
            });
            if (
              options &&
              !targetsBelongToProject(
                await readImportTransactionRecoveryTargets({
                  workspaceRoot: resolvedWorkspaceRoot,
                  transactionId
                }),
                options.targetRoot
              )
            )
              return null;
            const transaction =
              summary.state === "committed"
                ? await ImportTransaction.recover({
                    workspaceRoot: resolvedWorkspaceRoot,
                    transactionId
                  })
                : null;
            return { summary, transaction };
          })
        )
      );
    }
  );
  const pending: PendingImportTransaction[] = [];
  for (const entry of entries) {
    if (!entry) continue;
    // Release journal admission before acquiring the cleanup's storage targets.
    if (entry.transaction) {
      await entry.transaction.cleanupCommitted();
      continue;
    }
    const { summary } = entry;
    pending.push({
      transactionId: summary.transactionId,
      recoveryRoot: summary.recoveryRoot,
      createdAt: summary.createdAt,
      operationCount: summary.operationCount,
      phases: summary.phases
    });
  }
  return pending.sort((left, right) => {
    const createdAtOrder = left.createdAt.localeCompare(right.createdAt);
    return createdAtOrder === 0
      ? left.transactionId.localeCompare(right.transactionId)
      : createdAtOrder;
  });
}

export async function rollbackPendingImportTransaction(options: {
  workspaceRoot: string;
  transactionId: string;
  targetRoot?: string;
}): Promise<void> {
  const transaction = await withImportTransactionReadAdmission([options.workspaceRoot], [], () =>
    withImportTransactionLock(options.workspaceRoot, options.transactionId, async () => {
      if (
        options.targetRoot &&
        !targetsBelongToProject(
          await readImportTransactionRecoveryTargets(options),
          options.targetRoot
        )
      ) {
        throw new Error(
          `Import recovery '${options.transactionId}' does not belong to project '${options.targetRoot}'.`
        );
      }
      return ImportTransaction.recover(options);
    })
  );
  await transaction.rollback();
}
