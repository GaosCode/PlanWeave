import { z } from "zod";

const projectId = z.string().min(1);
const managedDirectoryIdentity = z
  .object({
    dev: z.number().int(),
    ino: z.number().int().positive(),
    birthtimeMs: z.number().positive()
  })
  .strict();

const desktopProjectPinSchema = z.discriminatedUnion("status", [
  z
    .object({
      home: z.string(),
      projectId,
      status: z.literal("unbound"),
      awaitingCatalog: z.boolean()
    })
    .strict(),
  z
    .object({
      projectId,
      status: z.literal("bound"),
      kind: z.enum(["external", "managed"]),
      createdAt: z.string().datetime(),
      rootPath: z.string().min(1),
      workspaceRoot: z.string().min(1),
      managedDirectoryIdentity: managedDirectoryIdentity.optional(),
      available: z.boolean()
    })
    .strict()
]);

export type DesktopProjectPin = z.infer<typeof desktopProjectPinSchema>;
export type BoundDesktopProjectPin = Extract<DesktopProjectPin, { status: "bound" }>;

export function legacyDesktopProjectPins(
  ids: string[],
  home: string
): DesktopProjectPin[] | undefined {
  if (ids.length === 0) return;
  return [...new Set(ids)].map((projectId) => ({
    home,
    projectId,
    status: "unbound",
    awaitingCatalog: true
  }));
}

export function normalizeDesktopProjectPins(value: unknown): DesktopProjectPin[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    const parsed = desktopProjectPinSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

export function compatibilityPinnedProjectIds(pins: DesktopProjectPin[], home: string): string[] {
  return [
    ...new Set(
      pins.flatMap((pin) =>
        (pin.status === "unbound" ? pin.home === home && pin.awaitingCatalog : pin.available)
          ? [pin.projectId]
          : []
      )
    )
  ];
}
