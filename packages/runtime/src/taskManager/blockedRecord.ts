import { randomUUID } from "node:crypto";

export function createBlockedRecord(blockedReason: string) {
  return { blockedRecordId: randomUUID(), blockedReason, retryRelease: undefined };
}
