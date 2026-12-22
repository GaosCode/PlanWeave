import { desktopAutoRunPhaseSchema } from "../autoRunEventSchema.js";
import { z } from "zod";
import { desktopProjectPromptIdentitySchema } from "./desktopProjectRenameInputSchema.js";
import { acpRunRecoveryExecutionSchema } from "../../autoRun/acpRunRecovery.js";

export const desktopAutoRunScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("project") }).strict(),
  z
    .object({
      kind: z.literal("task"),
      taskId: z.string().min(1)
    })
    .strict(),
  z
    .object({
      kind: z.literal("block"),
      blockRef: z.string().min(1)
    })
    .strict()
]);

export const desktopAutoRunCancellationSchema = desktopProjectPromptIdentitySchema.safeExtend({
  cancelledStart: z
    .object({
      canvasId: z.string().min(1).nullable(),
      scope: desktopAutoRunScopeSchema,
      runSessionId: z.string().min(1).nullish(),
      statePath: z.string().min(1),
      eventLogPath: z.string().min(1)
    })
    .strict()
});

export const desktopAutoRunCommandSchema = desktopProjectPromptIdentitySchema.safeExtend({
  command: desktopAutoRunCancellationSchema.shape.cancelledStart.extend({
    source: z.enum(["control", "unit"]),
    phase: desktopAutoRunPhaseSchema,
    startedAt: z.string().min(1),
    updatedAt: z.string().min(1),
    stepCount: z.number().int().nonnegative()
  })
});

export type DesktopAutoRunCommand = z.infer<typeof desktopAutoRunCommandSchema>;

export type DesktopAutoRunCancellation = z.infer<typeof desktopAutoRunCancellationSchema>;

/**
 * Per-run options only. Defaults stay in runtime and never rewrite the Plan Package.
 */
export const desktopAutoRunOptionsSchema = z
  .object({
    tmuxEnabled: z.boolean().optional(),
    acpRecovery: acpRunRecoveryExecutionSchema.nullable().optional(),
    executorOverride: z.string().trim().min(1).nullable().optional()
  })
  .strict();

/** Optional explicit step limit; undefined keeps runtime default (20). */
export const desktopAutoRunStepLimitSchema = z.number().int().positive().max(10_000);

export const desktopRuntimeResetOptionsSchema = z
  .object({
    force: z.boolean().optional(),
    reason: z.string().optional()
  })
  .strict();

export type DesktopAutoRunScopeInput = z.infer<typeof desktopAutoRunScopeSchema>;
export type DesktopAutoRunOptionsInput = z.infer<typeof desktopAutoRunOptionsSchema>;
export type DesktopRuntimeResetOptionsInput = z.infer<typeof desktopRuntimeResetOptionsSchema>;
