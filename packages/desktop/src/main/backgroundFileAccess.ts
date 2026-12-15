import type { planweaveHomeIsolation } from "@planweave-ai/runtime";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isBackgroundTest } from "./backgroundTest.js";

type Session = NonNullable<ReturnType<typeof planweaveHomeIsolation>>;
let session: Session | undefined;

export function bindBackgroundFileAccess(value: Session | undefined): void {
  if (session || !value) throw new Error("Invalid background filesystem session.");
  session = value;
}

function pathOf(value: unknown): string | undefined {
  if (value instanceof URL) return fileURLToPath(value);
  if (Buffer.isBuffer(value)) return value.toString();
  if (typeof value === "string") return value;
  if (typeof value === "number" || (value && typeof value === "object" && "fd" in value))
    return undefined;
  throw new Error("Unrecognized background filesystem request.");
}

function check(operation: string, args: unknown[]): boolean {
  if (!session) throw new Error("Background filesystem isolation is not initialized.");
  const { home, profile } = session;
  const paired = ["rename", "copyFile", "cp", "link", "symlink"].includes(operation);
  const paths = args.slice(0, paired ? 2 : 1).map(pathOf);
  for (const path of paths) {
    if (
      path &&
      (path.startsWith(home.root + sep) || path.startsWith(profile.root + sep)) &&
      path.split(/[\\/]/).includes("..")
    )
      throw new Error("PlanWeave Home isolation rejected parent traversal.");
  }
  const owners = paths.map((path) =>
    path === undefined
      ? undefined
      : home.contains(path)
        ? home
        : profile.contains(path)
          ? profile
          : undefined
  );
  if (!owners.some(Boolean)) return false;
  if (operation === "link" && owners[0] && owners[0] === owners[1] && paths[0] && paths[1]) {
    owners[0].linkPrivateFile(paths[0], paths[1]);
    return true;
  }
  if (
    operation === "symlink" ||
    operation === "link" ||
    (operation === "rename" && owners[0] !== owners[1])
  ) {
    throw new Error("PlanWeave Home isolation rejected a link or cross-boundary rename.");
  }
  const recursive = ["cp", "rm", "rename"].includes(operation);
  for (const [index, path] of paths.entries()) {
    if (path === undefined) continue;
    const owner = owners[index];
    if (!owner) continue;
    if (resolve(path) === owner.root && ["rm", "rename", "rmdir"].includes(operation)) {
      throw new Error("PlanWeave Home isolation rejected changing the session root.");
    }
    owner.checkEntry(path, recursive);
  }
  return false;
}

function isOperation(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === "function";
}

export function backgroundFileOperation<T extends (...args: never[]) => unknown>(
  fn: T,
  operation: string,
  asynchronous: boolean
): T {
  if (!isBackgroundTest()) return fn;
  return new Proxy(fn, {
    apply(target, receiver, args: unknown[]) {
      try {
        if (check(operation, args)) return Promise.resolve();
        return Reflect.apply(target, receiver, args);
      } catch (error) {
        if (asynchronous) return Promise.reject(error);
        throw error;
      }
    },
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      return key === "native" && isOperation(value)
        ? backgroundFileOperation(value, operation, asynchronous)
        : value;
    }
  });
}
