import { z } from "zod";

export const remoteRetryVersionSchema = z.union([z.uuid(), z.hash("sha256")]);

export const remoteRetryClaimSchema = z
  .object({
    requestId: z.uuid(),
    runId: z.string().min(1),
    version: remoteRetryVersionSchema,
    runVersion: z.hash("sha256")
  })
  .strict();

export type RemoteRetryClaim = z.infer<typeof remoteRetryClaimSchema>;
