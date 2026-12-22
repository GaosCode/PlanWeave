import { beginExecutorResultsWriter } from "./executorResultsLifecycle.js";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isNodeFileNotFoundError, optionalStat } from "../fs/optionalFile.js";
import {
  agentProcessEnv,
  defaultAgentProcessEnvironmentPolicy
} from "../process/agentProcessEnv.js";
import { tmuxRunnerSource } from "./tmuxRunnerScript.js";

export type TmuxSessionInfo = {
  sessionName: string;
  tmuxOwnerRunId?: string;
  attachCommand: string;
  readOnlyAttachCommand: string;
};

type TmuxServer = { socket: string; pid: number };

type ActiveTmuxSessionRecord = {
  server?: TmuxServer;
  token: string;
  sessionName: string;
  tmuxOwnerRunId?: string;
};

type RunInTmuxOptions = {
  command: string;
  args: string[];
  cwd: string;
  stdin: string;
  env?: NodeJS.ProcessEnv;
  stdoutPath: string;
  stderrPath: string;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  heartbeatIntervalMs?: number;
  tmux: TmuxSessionInfo;
  onStdout?: (chunk: string) => void | Promise<void>;
  onStderr?: (chunk: string) => void | Promise<void>;
  signal?: AbortSignal;
};

type TmuxDone = {
  exitCode: number;
  timedOut: boolean;
  limitExceeded?: TmuxOutputLimitExceeded;
};

type TmuxOutputLimitExceeded = {
  stream: "stdout" | "stderr";
  limitBytes: number;
};

let tmuxAvailable: boolean | null = null;
const activeTmuxSessions = new Map<string, ActiveTmuxSessionRecord>();
const TMUX_TERMINATE_FORCE_KILL_GRACE_MS = 500;
const TMUX_SESSION_RELEASE_POLL_COUNT = 50;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeRef(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "") || "run";
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function runCommand(
  command: string,
  args: string[],
  cwd?: string
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env = agentProcessEnv();
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

async function hasTmuxSession(sessionName: string, socket: string): Promise<boolean> {
  const result = await runCommand("tmux", ["-S", socket, "has-session", "-t", sessionName]);
  return result.exitCode === 0;
}

type TmuxTarget = TmuxServer & { sessionName: string; token: string };

async function tmuxPanePid({
  sessionName,
  socket,
  pid: serverPid,
  token
}: TmuxTarget): Promise<number | null> {
  const result = await runCommand("tmux", [
    "-S",
    socket,
    "display-message",
    "-p",
    "-t",
    sessionName,
    "#{session_id}\t#{pid}\t#{@planweave_owner}\t#{pane_pid}"
  ]);
  if (result.exitCode !== 0) return null;
  const [session, server, owner, pane] = result.stdout.trimEnd().split("\t");
  if (session !== sessionName) return null;
  if (server !== String(serverPid) || owner !== token)
    throw new Error("Cannot confirm original tmux session ownership.");
  const pid = Number(pane);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

type PaneProcess = { pid: number; parent: number; started: string };

async function processSnapshot() {
  const result = await runCommand("ps", ["-axo", "pid=,ppid=,lstart="]);
  if (result.exitCode !== 0)
    throw new Error(result.stderr || "Cannot inspect tmux process ownership.");
  const processes = new Map<number, PaneProcess>();
  for (const row of result.stdout.trim().split("\n")) {
    const [id, parent, ...start] = row.trim().split(/\s+/);
    const pid = Number(id);
    if (Number.isSafeInteger(pid) && pid > 0 && start.length)
      processes.set(pid, { pid, parent: Number(parent), started: start.join(" ") });
  }
  return processes;
}

async function paneProcesses(panePid: number) {
  const snapshot = await processSnapshot();
  const children = new Map<number, PaneProcess[]>();
  for (const child of snapshot.values()) {
    const group = children.get(child.parent) ?? [];
    group.push(child);
    children.set(child.parent, group);
  }
  const root = snapshot.get(panePid);
  if (!root) throw new Error("Cannot confirm tmux pane process.");
  const tree = [root];
  for (const member of tree) tree.push(...(children.get(member.pid) ?? []));
  return tree.reverse();
}

async function signalPaneProcesses(tree: PaneProcess[], signal: NodeJS.Signals) {
  const current = await processSnapshot();
  for (const { pid, started } of tree) {
    if (current.get(pid)?.started !== started) continue;
    try {
      process.kill(pid, signal);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    }
  }
}

async function terminateTmuxSession(target: TmuxTarget, confirmedStopped?: () => void) {
  const { sessionName, socket, pid, token } = target;
  const panePid = await tmuxPanePid(target);
  if (!panePid) return;
  const tree = await paneProcesses(panePid);
  const matches = `#{&&:#{==:#{pid},${pid}},#{&&:#{==:#{session_id},${sessionName}},#{&&:#{==:#{@planweave_owner},${token}},#{==:#{pane_pid},${panePid}}}}}`;
  const result = await runCommand("tmux", [
    "-S",
    socket,
    "if-shell",
    "-F",
    "-t",
    sessionName,
    matches,
    `display-message -p confirmed ; kill-session -t '${sessionName}'`,
    "display-message -p refused"
  ]);
  if (result.exitCode !== 0 || result.stdout.trim() !== "confirmed")
    throw new Error(result.stderr.trim() || "Cannot confirm original tmux session ownership.");
  await signalPaneProcesses(tree, "SIGTERM");
  await sleep(TMUX_TERMINATE_FORCE_KILL_GRACE_MS);
  await signalPaneProcesses(tree, "SIGKILL");
  if (confirmedStopped && !(await hasTmuxSession(sessionName, socket))) {
    const current = await processSnapshot();
    if (tree.every(({ pid, started }) => current.get(pid)?.started !== started)) confirmedStopped();
  }
}

export async function killActiveTmuxSessions(): Promise<string[]> {
  return killOwnedTmuxSessions([...activeTmuxSessions.values()]);
}

export function tmuxSessionsForRun(runId: string) {
  return [...activeTmuxSessions.values()]
    .filter((record) => record.tmuxOwnerRunId === runId)
    .map(({ sessionName, token, server }) => ({ sessionName, token, server }));
}

async function ownedTmuxTarget({ token, server }: ActiveTmuxSessionRecord) {
  if (!server) throw new Error("Missing original tmux server identity.");
  const { socket, pid } = server;
  const listed = await runCommand("tmux", [
    "list-sessions",
    "-F",
    "#{socket_path}\t#{pid}\t#{session_id}\t#{@planweave_owner}"
  ]);
  if (listed.exitCode !== 0) {
    const reason = listed.stderr.trim();
    if (
      reason === `no server running on ${socket}` ||
      reason === `error connecting to ${socket} (No such file or directory)`
    ) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ESRCH") return null;
        throw error;
      }
    }
    throw new Error(reason || "Cannot confirm tmux session ownership.");
  }
  const rows = listed.stdout.trimEnd().split("\n");
  if (rows.some((row) => !row.startsWith(`${socket}\t${pid}\t`)))
    throw new Error("Cannot verify original tmux server. Retry Stop on the original server.");
  const ids = rows.filter((line) => line.endsWith(`\t${token}`)).map((line) => line.split("\t")[2]);
  if (ids.length === 0) return null;
  if (ids.length !== 1 || !ids[0] || !/^\$\d+$/.test(ids[0]))
    throw new Error("Ambiguous tmux session ownership.");
  return { socket, pid, token, sessionName: ids[0] };
}

export async function killTmuxSessionsForRun(
  runId: string,
  records: ActiveTmuxSessionRecord[] = tmuxSessionsForRun(runId)
): Promise<string[]> {
  return killOwnedTmuxSessions(records);
}

async function killOwnedTmuxSessions(records: ActiveTmuxSessionRecord[]) {
  const killed: string[] = [];
  for (const record of records) {
    const target = await ownedTmuxTarget(record);
    if (target) {
      await terminateTmuxSession(target);
      if (await ownedTmuxTarget(record))
        throw new Error(`Could not release tmux session ${record.sessionName}`);
      killed.push(record.sessionName);
    }
    if (activeTmuxSessions.get(record.sessionName)?.token === record.token)
      activeTmuxSessions.delete(record.sessionName);
  }
  return killed;
}

export async function isTmuxAvailable(): Promise<boolean> {
  if (process.env.PLANWEAVE_DISABLE_TMUX === "1" || process.env.PLANWEAVE_DISABLE_TMUX === "true") {
    return false;
  }
  if (tmuxAvailable !== null) {
    return tmuxAvailable;
  }
  try {
    const result = await runCommand("tmux", ["-V"]);
    tmuxAvailable = result.exitCode === 0;
  } catch {
    tmuxAvailable = false;
  }
  return tmuxAvailable;
}

export async function createTmuxSessionInfo(options: {
  runDir: string;
  runId: string;
  tmuxOwnerRunId?: string;
  ref?: string;
  kind: "block" | "feedback";
  enabled?: boolean;
}): Promise<TmuxSessionInfo | null> {
  if (options.enabled === false) {
    return null;
  }
  if (!(await isTmuxAvailable())) {
    return null;
  }
  const label = safeRef(options.ref ?? options.kind);
  const name = `planweave-${label}-${safeRef(options.runId)}-${shortHash(options.runDir)}`.slice(
    0,
    100
  );
  return {
    sessionName: name,
    tmuxOwnerRunId: options.tmuxOwnerRunId,
    attachCommand: `tmux attach-session -t ${name}`,
    readOnlyAttachCommand: `tmux attach-session -r -t ${name}`
  };
}

export function tmuxMetadataPatch(info: TmuxSessionInfo | null): Record<string, unknown> {
  if (!info) {
    return {};
  }
  return {
    tmuxSessionId: info.sessionName,
    tmuxSessionName: info.sessionName,
    tmuxAttachCommand: info.attachCommand,
    tmuxReadOnlyAttachCommand: info.readOnlyAttachCommand
  };
}

export async function tmuxPathExists(path: string): Promise<boolean> {
  return (await optionalStat(path)) !== null;
}

export async function readNewTmuxText(
  path: string,
  offset: number,
  maxOffset?: number
): Promise<{ text: string; offset: number; limitExceeded: boolean }> {
  const metadata = await optionalStat(path);
  if (!metadata) {
    return { text: "", offset, limitExceeded: false };
  }
  const size = metadata.size;
  if (size <= offset) {
    return { text: "", offset, limitExceeded: false };
  }
  if (maxOffset !== undefined && offset >= maxOffset) {
    return { text: "", offset, limitExceeded: size > maxOffset };
  }
  const nextOffset = maxOffset === undefined ? size : Math.min(size, maxOffset);
  const length = nextOffset - offset;
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(path, "r");
  } catch (error) {
    if (isNodeFileNotFoundError(error)) {
      return { text: "", offset, limitExceeded: false };
    }
    throw error;
  }
  try {
    const buffer = Buffer.alloc(length);
    await file.read(buffer, 0, length, offset);
    return {
      text: buffer.toString("utf8"),
      offset: nextOffset,
      limitExceeded: maxOffset !== undefined && size > maxOffset
    };
  } finally {
    await file.close();
  }
}

async function flushTail(options: {
  path: string;
  offset: number;
  maxBytes?: number;
  onChunk?: (chunk: string) => void | Promise<void>;
}): Promise<{ offset: number; limitExceeded: boolean }> {
  const result = await readNewTmuxText(options.path, options.offset, options.maxBytes);
  if (result.text && options.onChunk) {
    await options.onChunk(result.text);
  }
  return { offset: result.offset, limitExceeded: result.limitExceeded };
}

async function waitForDoneFile(path: string): Promise<boolean> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (await tmuxPathExists(path)) {
      return true;
    }
    await sleep(100);
  }
  return tmuxPathExists(path);
}

export async function runCommandInTmux(options: RunInTmuxOptions): Promise<{
  stdoutPath: string;
  stderrPath: string;
  exitCode: number;
  timedOut: boolean;
  limitExceeded?: TmuxOutputLimitExceeded;
}> {
  await mkdir(dirname(options.stdoutPath), { recursive: true });
  await mkdir(dirname(options.stderrPath), { recursive: true });
  await writeFile(options.stdoutPath, "", "utf8");
  await writeFile(options.stderrPath, "", "utf8");

  const tmuxRoot = join(
    dirname(options.stdoutPath),
    `.tmux-${safeRef(basename(options.stdoutPath))}`
  );
  await mkdir(tmuxRoot, { recursive: true });
  const stdinPath = join(tmuxRoot, "stdin.txt");
  const donePath = join(tmuxRoot, "done.json");
  const heartbeatPath = join(dirname(options.stdoutPath), "heartbeat.json");
  const configPath = join(tmuxRoot, "command.json");
  const releasePath = join(tmuxRoot, "release");
  const runnerPath = join(tmuxRoot, "runner.mjs");
  const scriptPath = join(tmuxRoot, "session.sh");
  await writeFile(stdinPath, options.stdin, "utf8");
  await writeFile(
    configPath,
    JSON.stringify(
      {
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        env: defaultAgentProcessEnvironmentPolicy.apply(options.env ?? {}),
        strippedEnvironmentNames: defaultAgentProcessEnvironmentPolicy.executionControlSecretNames,
        stdinPath,
        stdoutPath: options.stdoutPath,
        stderrPath: options.stderrPath,
        donePath,
        heartbeatPath,
        heartbeatIntervalMs: options.heartbeatIntervalMs ?? null,
        timeoutMs: options.timeoutMs ?? null,
        maxStdoutBytes: options.maxStdoutBytes ?? null,
        maxStderrBytes: options.maxStderrBytes ?? null
      },
      null,
      2
    ),
    "utf8"
  );
  await writeFile(runnerPath, tmuxRunnerSource(configPath), "utf8");
  await writeFile(
    scriptPath,
    `#!/usr/bin/env bash
set +e
${shellQuote(process.execPath)} ${shellQuote(runnerPath)}
runner_exit=$?
for _ in {1..${TMUX_SESSION_RELEASE_POLL_COUNT}}; do
  if [ -f ${shellQuote(releasePath)} ]; then
    exit "$runner_exit"
  fi
  sleep 0.1
done
exit "$runner_exit"
`,
    "utf8"
  );
  await chmod(scriptPath, 0o755);

  const token = randomUUID();
  const started = await runCommand(
    "tmux",
    [
      "new-session",
      "-P",
      "-F",
      "#{pid}\t#{socket_path}",
      "-d",
      "-s",
      options.tmux.sessionName,
      "-c",
      options.cwd,
      scriptPath,
      ";",
      "set-option",
      "-t",
      options.tmux.sessionName,
      "@planweave_owner",
      token
    ],
    options.cwd
  );
  if (started.exitCode !== 0) {
    throw new Error(
      started.stderr.trim() || `tmux failed to start session '${options.tmux.sessionName}'.`
    );
  }
  const [pidText, socket] = started.stdout.trimEnd().split("\t");
  const pid = Number(pidText);
  if (!socket || !isAbsolute(socket) || !Number.isSafeInteger(pid) || pid <= 0)
    throw new Error("Cannot identify the original tmux server.");
  const finishResultsWriter = beginExecutorResultsWriter();
  const record = {
    token,
    server: { pid, socket },
    sessionName: options.tmux.sessionName,
    tmuxOwnerRunId: options.tmux.tmuxOwnerRunId
  };
  activeTmuxSessions.set(options.tmux.sessionName, record);

  let stdoutOffset = 0;
  let stderrOffset = 0;
  let observedLimitExceeded: TmuxOutputLimitExceeded | undefined;
  try {
    while (!(await tmuxPathExists(donePath))) {
      if (options.signal?.aborted) {
        const target = await ownedTmuxTarget(record);
        if (target) await terminateTmuxSession(target, finishResultsWriter);
        return {
          stdoutPath: options.stdoutPath,
          stderrPath: options.stderrPath,
          exitCode: 130,
          timedOut: false
        };
      }
      await sleep(100);
      const stdoutTail = await flushTail({
        path: options.stdoutPath,
        offset: stdoutOffset,
        maxBytes: options.maxStdoutBytes,
        onChunk: options.onStdout
      });
      stdoutOffset = stdoutTail.offset;
      if (stdoutTail.limitExceeded && options.maxStdoutBytes !== undefined) {
        observedLimitExceeded = { stream: "stdout", limitBytes: options.maxStdoutBytes };
      }
      const stderrTail = await flushTail({
        path: options.stderrPath,
        offset: stderrOffset,
        maxBytes: options.maxStderrBytes,
        onChunk: options.onStderr
      });
      stderrOffset = stderrTail.offset;
      if (stderrTail.limitExceeded && options.maxStderrBytes !== undefined) {
        observedLimitExceeded = observedLimitExceeded ?? {
          stream: "stderr",
          limitBytes: options.maxStderrBytes
        };
      }
      if (!(await hasTmuxSession(options.tmux.sessionName, socket))) {
        await waitForDoneFile(donePath);
        const finalStdoutTail = await flushTail({
          path: options.stdoutPath,
          offset: stdoutOffset,
          maxBytes: options.maxStdoutBytes,
          onChunk: options.onStdout
        });
        stdoutOffset = finalStdoutTail.offset;
        if (finalStdoutTail.limitExceeded && options.maxStdoutBytes !== undefined) {
          observedLimitExceeded = { stream: "stdout", limitBytes: options.maxStdoutBytes };
        }
        const finalStderrTail = await flushTail({
          path: options.stderrPath,
          offset: stderrOffset,
          maxBytes: options.maxStderrBytes,
          onChunk: options.onStderr
        });
        stderrOffset = finalStderrTail.offset;
        if (finalStderrTail.limitExceeded && options.maxStderrBytes !== undefined) {
          observedLimitExceeded = observedLimitExceeded ?? {
            stream: "stderr",
            limitBytes: options.maxStderrBytes
          };
        }
        if (await tmuxPathExists(donePath)) {
          break;
        }
        return {
          stdoutPath: options.stdoutPath,
          stderrPath: options.stderrPath,
          exitCode: observedLimitExceeded ? 1 : 130,
          timedOut: false,
          limitExceeded: observedLimitExceeded
        };
      }
    }
    const stdoutTail = await flushTail({
      path: options.stdoutPath,
      offset: stdoutOffset,
      maxBytes: options.maxStdoutBytes,
      onChunk: options.onStdout
    });
    stdoutOffset = stdoutTail.offset;
    if (stdoutTail.limitExceeded && options.maxStdoutBytes !== undefined) {
      observedLimitExceeded = { stream: "stdout", limitBytes: options.maxStdoutBytes };
    }
    const stderrTail = await flushTail({
      path: options.stderrPath,
      offset: stderrOffset,
      maxBytes: options.maxStderrBytes,
      onChunk: options.onStderr
    });
    stderrOffset = stderrTail.offset;
    if (stderrTail.limitExceeded && options.maxStderrBytes !== undefined) {
      observedLimitExceeded = observedLimitExceeded ?? {
        stream: "stderr",
        limitBytes: options.maxStderrBytes
      };
    }

    const done = JSON.parse(await readFile(donePath, "utf8")) as TmuxDone;
    const limitExceeded = done.limitExceeded ?? observedLimitExceeded;
    finishResultsWriter();
    return {
      stdoutPath: options.stdoutPath,
      stderrPath: options.stderrPath,
      exitCode: limitExceeded ? 1 : done.exitCode,
      timedOut: done.timedOut,
      limitExceeded
    };
  } catch (error) {
    const target = await ownedTmuxTarget(record);
    if (target) await terminateTmuxSession(target, finishResultsWriter);
    throw error;
  } finally {
    await writeFile(releasePath, "release\n", "utf8").catch(() => undefined);
    if (activeTmuxSessions.get(options.tmux.sessionName)?.token === token)
      activeTmuxSessions.delete(options.tmux.sessionName);
  }
}
