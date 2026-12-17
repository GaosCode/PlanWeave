import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const manifestPath = join(repositoryRoot, "vitest.suites.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const lineBreakPattern = /\r?\n/;
const testFilePattern = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const staticRelativeImportPattern =
  /\b(?:import|export)\s+(?:type\s+)?(?:[^;]*?\s+from\s+)?["'](\.{1,2}\/[^"']+)["']/g;
const dynamicRelativeImportPattern = /\bimport\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g;
const typeOnlyStaticExternalImportPattern =
  /\bimport\s+type\s+[^;]+?\s+from\s+["']node:(?:child_process|dgram|fs(?:\/promises)?|https?|net|tls)["'];?/g;
const typeOnlyExternalImportPattern =
  /\btypeof\s+import\s*\(\s*["']node:(?:child_process|dgram|fs(?:\/promises)?|https?|net|tls)["']\s*\)/g;
const sourceExtensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const externalApiPatterns = [
  /(?:from\s+|import\s*\()['"]node:(?:child_process|dgram|fs(?:\/promises)?|https?|net|tls)['"]/,
  /\btaskkill\b/,
  /\bSIG(?:TERM|KILL)\b/,
  /\b(?:chmod|chmodSync|mkdtemp|mkdtempSync|rename|renameSync|rm|rmSync|symlink|symlinkSync|tmpdir|unlink|unlinkSync|watch|watchFile)\s*\(/
];
const curatedPlatformTests = [
  "packages/runtime/src/__tests__/advisoryDirectoryLockProcess.test.ts",
  "packages/desktop/src/__tests__/agentToolsWindows.test.ts",
  "packages/desktop/src/__tests__/runtimeStateWatch.test.ts",
  "packages/mcp/src/__tests__/oauth.test.ts",
  "packages/mcp/src/__tests__/oauthRefresh.test.ts",
  "packages/mcp/src/__tests__/requestGuards.test.ts",
  "packages/mcp/src/__tests__/server.test.ts",
  "packages/runtime/src/__tests__/agentRunControlServer.test.ts",
  "packages/runtime/src/__tests__/agentRunControlTwoProcess.test.ts",
  "packages/runtime/src/__tests__/blockRunIndexConcurrency.test.ts",
  "packages/runtime/src/__tests__/managedProcessTree.test.ts",
  "packages/runtime/src/__tests__/stateConcurrency.test.ts"
];
const curatedPlatformTestSet = new Set(curatedPlatformTests);
const curatedPerformanceTests = [
  "packages/runtime/src/__tests__/blockRunIndexPerformance.test.ts",
  "packages/runtime/src/__tests__/stateDerivationPerformance.test.ts",
  "packages/server/src/__tests__/humanObserverRetentionPerformance.test.ts",
  "packages/server/src/__tests__/serverDataArchiveResources.test.ts"
];
const curatedPerformanceTestSet = new Set(curatedPerformanceTests);
const suiteNames = ["unit", "integration", "platform", "performance"];
const integrationShardNames = ["cli", "core", "distributed"];
const integrationShardNameSet = new Set(integrationShardNames);

function trackedTestFiles() {
  return execFileSync("git", ["ls-files", "--cached", "--", "packages"], {
    cwd: repositoryRoot,
    encoding: "utf8"
  })
    .split(lineBreakPattern)
    .filter((file) => testFilePattern.test(file))
    .sort();
}

function fail(diagnostics) {
  process.stderr.write(
    `Test suite classification is invalid:\n${diagnostics.map((error) => `- ${error}`).join("\n")}\n`
  );
  process.exit(1);
}

function repositoryPath(file) {
  return relative(repositoryRoot, file).split(sep).join(posix.sep);
}

function isTestSupportFile(file) {
  const pathParts = repositoryPath(file).split(posix.sep);
  return pathParts.some(
    (part, index) => part === "__tests__" && pathParts[index + 1] === "support"
  );
}

function relativeImports(source) {
  const imports = [];
  for (const pattern of [staticRelativeImportPattern, dynamicRelativeImportPattern]) {
    for (const match of source.matchAll(pattern)) {
      imports.push(match[1]);
    }
  }
  return imports;
}

function usesExternalApi(source) {
  const executableSource = source
    .replace(typeOnlyStaticExternalImportPattern, "")
    .replace(typeOnlyExternalImportPattern, "");
  return externalApiPatterns.some((pattern) => pattern.test(executableSource));
}

function importedFile(importer, specifier) {
  const target = resolve(dirname(importer), specifier);
  const extension = extname(target);
  const candidates = [target];
  if (extension) {
    const base = target.slice(0, -extension.length);
    if ([".js", ".jsx", ".mjs", ".cjs"].includes(extension)) {
      candidates.push(
        ...sourceExtensions.map((candidateExtension) => `${base}${candidateExtension}`)
      );
    }
  } else {
    candidates.push(
      ...sourceExtensions.map((candidateExtension) => `${target}${candidateExtension}`)
    );
    candidates.push(
      ...sourceExtensions.map((candidateExtension) => join(target, `index${candidateExtension}`))
    );
  }
  return candidates.find(
    (candidate) =>
      existsSync(candidate) && statSync(candidate).isFile() && isTestSupportFile(candidate)
  );
}

function externalApiImportChain(testFile) {
  const testPath = join(repositoryRoot, testFile);
  const visited = new Set();

  function visit(file, chain) {
    if (visited.has(file)) {
      return;
    }
    visited.add(file);
    const source = readFileSync(file, "utf8");
    const currentChain = [...chain, repositoryPath(file)];
    if (usesExternalApi(source)) {
      return currentChain;
    }
    for (const specifier of relativeImports(source)) {
      const imported = importedFile(file, specifier);
      if (imported) {
        const match = visit(imported, currentChain);
        if (match) {
          return match;
        }
      }
    }
  }

  return visit(testPath, []);
}

const validationErrors = [];
if (!(manifest && Array.isArray(manifest.groups))) {
  fail(["vitest.suites.json must contain a groups array."]);
}

const assignments = new Map();
const groupsByRoot = new Map();
for (const group of manifest.groups) {
  if (
    typeof group.root !== "string" ||
    !Array.isArray(group.unit) ||
    !Array.isArray(group.integration) ||
    !Array.isArray(group.platform) ||
    !Array.isArray(group.performance)
  ) {
    validationErrors.push(
      "Each group must define root, unit, integration, platform, and performance."
    );
  } else {
    if (groupsByRoot.has(group.root)) {
      validationErrors.push(`Group root ${JSON.stringify(group.root)} is defined more than once.`);
    } else {
      groupsByRoot.set(group.root, group);
    }
    for (const suite of suiteNames) {
      for (const fileName of group[suite]) {
        if (typeof fileName !== "string" || fileName !== posix.basename(fileName)) {
          validationErrors.push(`${group.root}/${String(fileName)} must be a test file basename.`);
        } else {
          const file = posix.join(group.root, fileName);
          const previous = assignments.get(file);
          if (previous) {
            validationErrors.push(`${file} is assigned to both ${previous} and ${suite}.`);
          } else {
            assignments.set(file, suite);
          }
        }
      }
    }
  }
}

const integrationShardAssignments = new Map();
if (
  typeof manifest.integrationShards !== "object" ||
  manifest.integrationShards === null ||
  Array.isArray(manifest.integrationShards)
) {
  validationErrors.push(
    "vitest.suites.json must contain an integrationShards object with cli, core, and distributed arrays."
  );
} else {
  for (const shardName of Object.keys(manifest.integrationShards)) {
    if (!integrationShardNameSet.has(shardName)) {
      validationErrors.push(
        `integrationShards contains unknown shard ${JSON.stringify(shardName)}; expected only cli, core, and distributed.`
      );
    }
  }
  for (const shardName of integrationShardNames) {
    const roots = manifest.integrationShards[shardName];
    if (!Array.isArray(roots)) {
      validationErrors.push(`integrationShards.${shardName} must be an array of group roots.`);
      continue;
    }
    for (const [index, root] of roots.entries()) {
      if (typeof root !== "string" || root.length === 0 || root.trim() !== root) {
        validationErrors.push(
          `integrationShards.${shardName}[${index}] must be a non-empty group root string.`
        );
        continue;
      }
      if (!groupsByRoot.has(root)) {
        validationErrors.push(
          `Integration shard ${JSON.stringify(shardName)} references unknown group root ${JSON.stringify(root)}.`
        );
        continue;
      }
      const shards = integrationShardAssignments.get(root) ?? [];
      shards.push(shardName);
      integrationShardAssignments.set(root, shards);
    }
  }
}

for (const [root, group] of groupsByRoot) {
  const shards = integrationShardAssignments.get(root) ?? [];
  if (group.integration.length > 0 && shards.length !== 1) {
    validationErrors.push(
      `Integration group root ${JSON.stringify(root)} must be assigned to exactly one integration shard; found ${shards.length}${shards.length > 0 ? ` (${shards.join(", ")})` : ""}.`
    );
  }
  if (group.integration.length === 0 && shards.length > 0) {
    validationErrors.push(
      `Group root ${JSON.stringify(root)} has no integration tests and must not be assigned to an integration shard.`
    );
  }
}

const tracked = trackedTestFiles();
const trackedSet = new Set(tracked);
for (const file of tracked) {
  if (!assignments.has(file)) {
    validationErrors.push(`${file} is not assigned to a suite.`);
  }
}
for (const file of assignments.keys()) {
  if (!trackedSet.has(file)) {
    validationErrors.push(`${file} is listed but is not a tracked test file.`);
  }
}
for (const file of curatedPlatformTests) {
  if (assignments.get(file) !== "platform") {
    validationErrors.push(`${file} must remain in the platform suite.`);
  }
}
for (const file of curatedPerformanceTests) {
  if (assignments.get(file) !== "performance") {
    validationErrors.push(`${file} must remain in the performance suite.`);
  }
}
for (const [file, suite] of assignments) {
  if (suite === "platform" && !curatedPlatformTestSet.has(file)) {
    validationErrors.push(
      `${file} is not curated for the platform matrix; assign it to integration instead.`
    );
  }
  if (suite === "performance" && !curatedPerformanceTestSet.has(file)) {
    validationErrors.push(
      `${file} is not curated for the performance job; assign it to integration instead.`
    );
  }
  if (suite === "unit" && trackedSet.has(file)) {
    const importChain = externalApiImportChain(file);
    if (importChain) {
      validationErrors.push(
        `${file} uses external APIs via ${importChain.join(" -> ")} but is assigned to unit.`
      );
    }
  }
}

if (validationErrors.length > 0) {
  fail(validationErrors);
}

const unitCount = [...assignments.values()].filter((suite) => suite === "unit").length;
const integrationCount = [...assignments.values()].filter(
  (suite) => suite === "integration"
).length;
const platformCount = [...assignments.values()].filter((suite) => suite === "platform").length;
const performanceCount = assignments.size - unitCount - integrationCount - platformCount;
process.stdout.write(
  `Test suite classification valid: ${unitCount} unit, ${integrationCount} integration, ${platformCount} platform, ${performanceCount} performance.\n`
);
