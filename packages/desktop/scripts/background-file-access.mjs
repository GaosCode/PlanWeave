import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const packages = dirname(desktop);
const boundary = resolve(desktop, "src/main/backgroundFileAccess.ts");
const synchronous = [
  "accessSync",
  "chmodSync",
  "copyFileSync",
  "createReadStream",
  "createWriteStream",
  "existsSync",
  "lstatSync",
  "mkdirSync",
  "mkdtempSync",
  "openSync",
  "opendirSync",
  "readFileSync",
  "realpathSync",
  "renameSync",
  "rmdirSync",
  "statSync",
  "symlinkSync",
  "unlinkSync",
  "watch",
  "writeFileSync"
];
const asynchronous = [
  "access",
  "appendFile",
  "chmod",
  "chown",
  "copyFile",
  "cp",
  "link",
  "lstat",
  "mkdir",
  "mkdtemp",
  "open",
  "opendir",
  "readdir",
  "readFile",
  "readlink",
  "realpath",
  "rename",
  "rm",
  "rmdir",
  "stat",
  "symlink",
  "unlink",
  "writeFile"
];

export const backgroundFileAccessPlugin = {
  name: "planweave-background-file-access",
  setup(build) {
    build.onResolve({ filter: /^(node:)?fs(\/promises)?$/ }, ({ path, importer, namespace }) => {
      if (namespace !== "file" || !importer) return;
      const local = relative(packages, importer).split(sep).join("/");
      if (!/^[^/]+\/(src|dist)\//.test(local) || local.includes("/node_modules/")) return;
      if (
        local === "desktop/src/main/backgroundTest.ts" ||
        /^runtime\/(src|dist)\/homeIsolation\.[jt]s$/.test(local)
      )
        return;
      return { path: path.replace(/^node:/, ""), namespace: "planweave-fs" };
    });
    build.onLoad({ filter: /.*/, namespace: "planweave-fs" }, ({ path }) => {
      const asyncFs = path === "fs/promises";
      const source = [
        `import * as fs from "node:${path}";`,
        `import {backgroundFileOperation} from ${JSON.stringify(boundary)};`,
        ...(!asyncFs
          ? [
              'export { constants, fstatSync, fchmodSync, readSync, writeSync, closeSync } from "node:fs";'
            ]
          : []),
        ...(asyncFs ? asynchronous : synchronous).map(
          (name) =>
            `export const ${name}=backgroundFileOperation(fs.${name}, "${name.replace(/Sync$/, "")}", ${asyncFs});`
        )
      ];
      return { contents: source.join("\n"), resolveDir: desktop };
    });
  }
};
