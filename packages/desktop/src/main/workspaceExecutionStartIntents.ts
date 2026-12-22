import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  isRemoteRetryStart,
  desktopWorkspaceExecutionStartInputSchema,
  desktopWorkspaceExecutionStartCancellationInputSchema,
  type DesktopWorkspaceExecutionStartInput
} from "../shared/workspaceExecution.js";

const ownerSettlementSchema = z.strictObject({
  startRequestId: z.string().min(1),
  sessionId: z.string().regex(/^SESSION-\d{4,}$/),
  phase: z.enum(["completed", "failed", "stopped"]),
  bindingId: z.string().min(1),
  operationId: z.string().min(1),
  dispatchId: z.string().min(1),
  executionAttemptId: z.string().min(1),
  sourceRevision: z.string().min(1),
  graphFingerprint: z.string().min(1)
});
export type OwnerSettlement = z.infer<typeof ownerSettlementSchema>;

const intentSchema = z
  .object({
    input: desktopWorkspaceExecutionStartInputSchema,
    settled: z.boolean(),
    ownerSettlement: ownerSettlementSchema.optional(),
    owner: z
      .object({ pid: z.number().int().positive(), instanceId: z.string().uuid() })
      .strict()
      .optional(),
    cancellationConfirmed: z.boolean(),
    cancellation: desktopWorkspaceExecutionStartCancellationInputSchema.nullable()
  })
  .strict();
type StartIntent = z.infer<typeof intentSchema>;
const processOwner = { pid: process.pid, instanceId: randomUUID() };

export function workspaceStartDispatchKey(startRequestId: string): string {
  return `workspace-execution-${startRequestId}`;
}

export class WorkspaceExecutionStartIntents {
  readonly owner = processOwner;

  constructor(private readonly root: string) {}

  ownerHasEnded(intent: StartIntent): boolean {
    const owner = intent.owner;
    if (!owner) return false;
    if (owner.pid === processOwner.pid) return owner.instanceId !== processOwner.instanceId;
    try {
      process.kill(owner.pid, 0);
      return false;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error) {
        if (error.code === "ESRCH") return true;
        if (error.code === "EPERM") return false;
      }
      throw error;
    }
  }

  private directory(locator: DesktopWorkspaceExecutionStartInput["locator"]) {
    return join(
      this.root,
      "start-intents",
      createHash("sha256")
        .update(JSON.stringify(Object.entries(locator).sort(([a], [b]) => a.localeCompare(b))))
        .digest("hex")
    );
  }

  private path(input: DesktopWorkspaceExecutionStartInput) {
    if (!input.startRequestId) throw new Error("workspace_execution_start_identity_required");
    return join(
      this.directory(input.locator),
      `${createHash("sha256").update(input.startRequestId).digest("hex")}.json`
    );
  }

  async read(input: DesktopWorkspaceExecutionStartInput): Promise<StartIntent | null> {
    const intent = await this.readStored(input);
    if (intent && !isDeepStrictEqual(intent.input, input))
      throw new Error("workspace_execution_resume_mismatch");
    return intent;
  }

  async ownerRetryForSession(input: DesktopWorkspaceExecutionStartInput, key: string | undefined) {
    const prefix = workspaceStartDispatchKey("");
    const id = key?.startsWith(prefix) ? key.slice(prefix.length) : undefined;
    if (!isRemoteRetryStart(id)) {
      if ("retry" in input && input.retry) throw new Error("workspace_execution_resume_mismatch");
      return undefined;
    }
    const original = (await this.readStored({ ...input, startRequestId: id }))?.input;
    if (
      !original ||
      !("retry" in original) ||
      !original.retry ||
      original.startRequestId !== id ||
      !isDeepStrictEqual(original.locator, input.locator) ||
      original.blockRef !== input.blockRef ||
      ("retry" in input && input.retry && !isDeepStrictEqual(original.retry, input.retry))
    )
      throw new Error("workspace_execution_resume_mismatch");
    return original.retry;
  }

  private async readStored(
    input: DesktopWorkspaceExecutionStartInput
  ): Promise<StartIntent | null> {
    try {
      const intent = intentSchema.parse(JSON.parse(await readFile(this.path(input), "utf8")));
      return intent;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
        return null;
      throw error;
    }
  }

  async write(intent: StartIntent): Promise<void> {
    const target = this.path(intent.input);
    await mkdir(this.directory(intent.input.locator), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(intentSchema.parse(intent)), { mode: 0o600 });
    await rename(temporary, target);
  }

  async list(locator: DesktopWorkspaceExecutionStartInput["locator"]): Promise<StartIntent[]> {
    const directory = this.directory(locator);
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
        return [];
      throw error;
    }
    const records = await Promise.all(
      names
        .filter((name) => name.endsWith(".json"))
        .map(async (name) =>
          intentSchema.parse(JSON.parse(await readFile(join(directory, name), "utf8")))
        )
    );
    for (const record of records) {
      if (!isDeepStrictEqual(record.input.locator, locator))
        throw new Error("workspace_execution_resume_mismatch");
    }
    return records;
  }
}
