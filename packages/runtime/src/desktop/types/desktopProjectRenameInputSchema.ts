import { z } from "zod";
import { projectKinds, projectMetadataSchema } from "../../projectMetadata.js";
import { desktopProjectReferenceSchema } from "./desktopBridgeInputSchemas.js";

const directoryIdentitySchema = z
  .object({
    dev: z.number().int(),
    ino: z.number().int().positive(),
    birthtimeMs: z.number().positive()
  })
  .strict()
  .optional();

const desktopProjectRenameIdentitySchema = z
  .object({
    createdAt: projectMetadataSchema.shape.createdAt,
    kind: z.enum(projectKinds),
    rootPath: projectMetadataSchema.shape.rootPath,
    workspaceRoot: projectMetadataSchema.shape.rootPath,
    managedDirectoryIdentity: directoryIdentitySchema,
    workspaceDirectoryIdentity: directoryIdentitySchema
  })
  .strict();

export type DesktopProjectRenameIdentity = z.infer<typeof desktopProjectRenameIdentitySchema>;

export const desktopProjectRenameRequestSchema = desktopProjectReferenceSchema
  .extend({
    name: z.string().trim().min(1),
    expectedIdentity: desktopProjectRenameIdentitySchema
  })
  .strict();

export const desktopProjectPromptIdentitySchema = desktopProjectRenameIdentitySchema
  .extend(desktopProjectReferenceSchema.shape)
  .refine(
    (owner) =>
      owner.kind === "external"
        ? !owner.managedDirectoryIdentity
        : !owner.workspaceDirectoryIdentity,
    {
      message: "Directory identity must match the project kind."
    }
  );

const promptOwnerRequestSchema = z
  .object({
    projectRoot: projectMetadataSchema.shape.rootPath,
    expectedIdentity: desktopProjectPromptIdentitySchema
  })
  .strict()
  .refine(({ projectRoot, expectedIdentity }) => projectRoot === expectedIdentity.rootPath, {
    message: "The prompt must belong to the selected project."
  });

export const desktopProjectPromptRequestSchema = promptOwnerRequestSchema.safeExtend({
  markdown: z.string()
});

export const desktopProjectPromptPolicyRequestSchema = promptOwnerRequestSchema.safeExtend({
  patch: z.object({ includeGlobalPrompt: z.boolean() }).partial().strict()
});

export type DesktopProjectPromptPolicyRequest = z.infer<
  typeof desktopProjectPromptPolicyRequestSchema
>;
export type DesktopProjectPromptRequest = z.infer<typeof desktopProjectPromptRequestSchema>;
