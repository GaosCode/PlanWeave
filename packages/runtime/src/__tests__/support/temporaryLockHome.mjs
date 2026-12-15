import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { createTestDirectories } from "../../../../../scripts/test-temporary-directories.mjs";

function setLockHome(home) {
  const original = os.userInfo;
  os.userInfo = (options) => {
    const info = original(options);
    info.homedir = Buffer.isBuffer(info.homedir) ? Buffer.from(home) : home;
    return info;
  };
  syncBuiltinESMExports();
  return () => {
    os.userInfo = original;
    syncBuiltinESMExports();
  };
}

const inherited = new URL(import.meta.url).searchParams.get("lockHome");
if (inherited) setLockHome(inherited);

export function temporaryLockHome() {
  const directories = createTestDirectories();
  const { path } = directories.create("pw-lock-home-");
  const preload = new URL(import.meta.url);
  preload.searchParams.set("lockHome", path);
  const options = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = [options, `--import=${preload.href}`].filter(Boolean).join(" ");
  const restore = setLockHome(path);
  return () => {
    restore();
    if (options === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = options;
    directories.cleanup();
  };
}
