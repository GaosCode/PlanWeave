import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { planweaveHomeIsolation } from "@planweave-ai/runtime";
import type { Session } from "electron";

type DownloadSession = Pick<Session, "on">;
const guarded = new WeakSet<DownloadSession>();

export function guardBackgroundDownloads(session: DownloadSession): void {
  const isolation = planweaveHomeIsolation();
  if (!isolation || guarded.has(session)) return;
  const { profile } = isolation;
  session.on("will-download", (event, item) => {
    try {
      const downloads = profile.directory(join(profile.root, "downloads"), true);
      const directory = mkdtempSync(join(downloads, "attachment-"));
      const target = join(directory, `${randomUUID()}.bin`);
      if (profile.file(target)) throw new Error("Download target already exists.");
      item.setSavePath(target);
      if (item.getSavePath() !== target || profile.file(target))
        throw new Error("Unsafe download target.");
    } catch (error) {
      event.preventDefault();
      console.error("Background download cancelled:", error);
    }
  });
  guarded.add(session);
}
