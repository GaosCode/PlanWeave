import { z } from "zod";
import { isRecord } from "./runtimeBridgeValidationFailure.js";

const admissions = new WeakMap<object, Map<string, AbortController>>();

export function cancelRetryAdmission(sender: object, id: string) {
  admissions.get(sender)?.get(z.uuid().parse(id))?.abort(new Error("auto_run_retry_aborted"));
}

export function retrySignal(sender: object, id: string) {
  return admissions.get(sender)?.get(id)?.signal;
}

export async function withRetryAdmission<T>(
  sender: object,
  id: string,
  run: () => T
): Promise<Awaited<T>> {
  const pending = admissions.get(sender) ?? new Map<string, AbortController>();
  if (pending.has(id)) throw new Error("auto_run_retry_already_pending");
  admissions.set(sender, pending);
  pending.set(id, new AbortController());
  try {
    return await run();
  } finally {
    pending.delete(id);
    if (!pending.size) admissions.delete(sender);
  }
}

export function retryAdmissionId(method: string, args: readonly unknown[]) {
  const input =
    method === "startAutoRun"
      ? args[4]
      : method === "unblockBlock" && isRecord(args[3])
        ? args[3].retry
        : undefined;
  return isRecord(input) ? z.uuid().parse(input.requestId) : undefined;
}
