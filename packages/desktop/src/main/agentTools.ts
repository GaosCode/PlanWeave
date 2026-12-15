import { execFile, type ExecFileOptions } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  agentProcessEnv,
  agentProcessPath,
  listWslDistributions,
  readWslLoginPath,
  resolveWindowsProcessInvocation,
  wslLauncherEnvironment,
  type DesktopAgentDetection,
  type DesktopAgentToolProfile,
  type DesktopWslEnvironment,
  type ExecutionHost
} from "@planweave-ai/runtime";
import { DesktopSettingsStore } from "./desktopSettingsStore.js";

const agentVersionDetectionTimeoutMs = 5_000;
const agentAcpDetectionTimeoutMs = 15_000;

const agentProfiles: DesktopAgentToolProfile[] = [
  {
    kind: "codex",
    runnerKind: "cli",
    name: "Codex",
    command: "codex",
    versionArgs: ["--version"],
    execArgs: ["exec", "-"],
    fullAccessArgs: ["exec", "--sandbox", "danger-full-access", "-"],
    loginCommands: ["codex login"]
  },
  {
    kind: "claude-code",
    runnerKind: "cli",
    name: "Claude Code",
    command: "claude",
    versionArgs: ["--version"],
    execArgs: ["-p"],
    fullAccessArgs: ["--dangerously-skip-permissions", "-p"],
    loginCommands: ["claude auth login"]
  },
  {
    kind: "opencode",
    runnerKind: "cli",
    name: "OpenCode",
    command: "opencode",
    versionArgs: ["--version"],
    execArgs: ["run", "-"],
    fullAccessArgs: ["run", "--auto", "-"],
    loginCommands: ["opencode auth login"]
  },
  {
    kind: "pi",
    runnerKind: "cli",
    name: "Pi",
    command: "pi",
    versionArgs: ["--version"],
    execArgs: ["-p"],
    fullAccessArgs: ["-p"]
  },
  {
    kind: "grok",
    runnerKind: "cli",
    name: "Grok",
    command: "grok",
    versionArgs: ["--version"],
    execArgs: ["--no-auto-update", "--prompt-file"],
    fullAccessArgs: ["--always-approve", "--no-auto-update", "--prompt-file"],
    loginCommands: ["grok auth login"]
  },
  {
    kind: "codex",
    runnerKind: "acp",
    name: "Codex",
    command: "codex-acp",
    versionArgs: [],
    execArgs: [],
    fullAccessArgs: [],
    installCommand: "npm install -g @agentclientprotocol/codex-acp",
    loginCommands: ["codex login"]
  },
  {
    kind: "claude-code",
    runnerKind: "acp",
    name: "Claude Code",
    command: "claude-agent-acp",
    versionArgs: [],
    execArgs: [],
    fullAccessArgs: [],
    installCommand: "npm install -g @agentclientprotocol/claude-agent-acp",
    loginCommands: ["claude auth login"]
  },
  {
    kind: "opencode",
    runnerKind: "acp",
    name: "OpenCode",
    command: "opencode",
    versionArgs: ["acp", "--help"],
    reportsVersion: false,
    execArgs: ["acp"],
    fullAccessArgs: [],
    loginCommands: ["opencode auth login"]
  },
  {
    kind: "pi",
    runnerKind: "acp",
    name: "Pi",
    command: "pi-acp",
    versionArgs: [],
    execArgs: [],
    fullAccessArgs: [],
    installCommand: "npm install -g pi-acp",
    loginCommands: ["pi"]
  },
  {
    kind: "grok",
    runnerKind: "acp",
    name: "Grok",
    command: "grok",
    versionArgs: ["--no-auto-update", "agent", "stdio", "--help"],
    reportsVersion: false,
    execArgs: ["--no-auto-update", "agent", "stdio"],
    fullAccessArgs: [],
    loginCommands: ["grok auth login"]
  },
  {
    kind: "codebuddy",
    runnerKind: "acp",
    name: "CodeBuddy",
    command: "codebuddy-code",
    versionArgs: ["--version"],
    execArgs: ["--acp"],
    fullAccessArgs: [],
    installCommand: "npm install -g @tencent-ai/codebuddy-code",
    loginCommands: ["codebuddy-code"]
  }
];

export type AgentDetectionPathOptions = {
  envPath?: string | undefined;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
};

/** @see agentProcessPath — desktop alias kept for existing imports/tests. */
export function agentDetectionPath(
  envPathOrOptions?: string | AgentDetectionPathOptions,
  platformArg: NodeJS.Platform = process.platform
): string {
  return agentProcessPath(envPathOrOptions, platformArg);
}

/** @see agentProcessEnv — desktop alias kept for existing imports/tests. */
export function agentDetectionEnv(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  return agentProcessEnv(options);
}

function execFileText(
  command: string,
  args: string[],
  options: ExecFileOptions
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

async function executableAvailable(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): Promise<boolean> {
  if (platform === "win32") {
    return resolveWindowsProcessInvocation({ command, env }) !== null;
  }
  const candidates = isAbsolute(command)
    ? [command]
    : agentDetectionPath({ env, platform })
        .split(":")
        .map((entry) => join(entry, command));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return true;
    } catch {}
  }
  return false;
}

async function runAgentProbe(
  command: string,
  args: string[],
  options: ExecFileOptions,
  platform: NodeJS.Platform = process.platform
): Promise<{ stdout: string; stderr: string }> {
  if (platform !== "win32") {
    return execFileText(command, args, options);
  }
  const invocation = resolveWindowsProcessInvocation({
    command,
    args,
    env: options.env as NodeJS.ProcessEnv | undefined
  });
  if (!invocation) {
    throw Object.assign(new Error(`Command '${command}' was not found on PATH.`), {
      code: "ENOENT"
    });
  }
  return execFileText(invocation.command, invocation.args, {
    ...options,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    windowsHide: true
  });
}

async function runWslAgentProbe(
  profile: DesktopAgentToolProfile,
  executionHost: Extract<ExecutionHost, { kind: "wsl" }>,
  loginPath: string
): Promise<{ stdout: string; stderr: string }> {
  const probeArgs =
    profile.versionArgs.length === 0
      ? [
          "--distribution",
          executionHost.distribution,
          "--exec",
          "env",
          `PATH=${loginPath}`,
          "sh",
          "-c",
          'command -v -- "$1" >/dev/null',
          "planweave-wsl-detect",
          profile.command
        ]
      : [
          "--distribution",
          executionHost.distribution,
          "--exec",
          "env",
          `PATH=${loginPath}`,
          profile.command,
          ...profile.versionArgs
        ];
  return execFileText("wsl.exe", probeArgs, {
    env: wslLauncherEnvironment(agentDetectionEnv({ platform: "win32" })),
    timeout:
      profile.runnerKind === "acp" ? agentAcpDetectionTimeoutMs : agentVersionDetectionTimeoutMs,
    maxBuffer: 64 * 1024,
    windowsHide: true
  });
}

function missingExecutableReason(profile: DesktopAgentToolProfile): string {
  const missing = `Command '${profile.command}' was not found on PATH.`;
  if (profile.installCommand) {
    return `${missing} Install the ACP adapter, then click Refresh: ${profile.installCommand}`;
  }
  return missing;
}

async function detectAgent(
  profile: DesktopAgentToolProfile,
  platform: NodeJS.Platform = process.platform,
  executionHost: ExecutionHost = { kind: "native" },
  wslLoginPath?: string
): Promise<DesktopAgentDetection> {
  const env = agentDetectionEnv({ platform });
  try {
    if (executionHost.kind === "wsl") {
      if (platform !== "win32") {
        throw new Error("WSL execution host is only available on Windows.");
      }
      if (!wslLoginPath) {
        throw new Error(
          `Login-shell PATH is unavailable in WSL distribution '${executionHost.distribution}'.`
        );
      }
      const { stdout, stderr } = await runWslAgentProbe(
        {
          ...profile,
          versionArgs: profile.versionArgs.length === 0 ? [] : profile.versionArgs
        },
        executionHost,
        wslLoginPath
      );
      const version = `${stdout}${stderr}`.trim().split(/\r?\n/)[0] ?? "";
      return {
        ...profile,
        executionHost,
        installed: true,
        version:
          profile.versionArgs.length === 0 || profile.reportsVersion === false
            ? null
            : version || null,
        unavailableReason: null
      };
    }
    if (profile.versionArgs.length === 0) {
      const installed = await executableAvailable(profile.command, env, platform);
      return {
        ...profile,
        executionHost,
        installed,
        version: null,
        unavailableReason: installed ? null : missingExecutableReason(profile)
      };
    }
    const { stdout, stderr } = await runAgentProbe(
      profile.command,
      profile.versionArgs,
      {
        env,
        timeout:
          profile.runnerKind === "acp"
            ? agentAcpDetectionTimeoutMs
            : agentVersionDetectionTimeoutMs,
        maxBuffer: 64 * 1024
      },
      platform
    );
    const version = `${stdout}${stderr}`.trim().split(/\r?\n/)[0] ?? "";
    return {
      ...profile,
      executionHost,
      installed: true,
      version: profile.reportsVersion === false ? null : version || null,
      unavailableReason: null
    };
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    const looksMissing =
      /not found|ENOENT|was not found/i.test(message) || message.includes(profile.command);
    return {
      ...profile,
      executionHost,
      installed: false,
      version: null,
      unavailableReason:
        looksMissing && profile.installCommand ? missingExecutableReason(profile) : message
    };
  }
}

export async function detectWslEnvironment(
  platform: NodeJS.Platform = process.platform
): Promise<DesktopWslEnvironment> {
  if (platform !== "win32") {
    return {
      supported: false,
      available: false,
      distributions: [],
      unavailableReason: "WSL is only available on Windows."
    };
  }
  const result = await listWslDistributions({ platform });
  return { supported: true, ...result };
}

export function backgroundAgentTools(executionHost: ExecutionHost): DesktopAgentDetection[] {
  return agentProfiles.map((profile) => ({
    ...profile,
    executionHost,
    installed: false,
    version: null,
    unavailableReason: "Agent detection is disabled during background testing."
  }));
}

export async function detectAgentTools(
  platform: NodeJS.Platform = process.platform,
  hostOverride?: ExecutionHost
): Promise<DesktopAgentDetection[]> {
  const executionHost =
    hostOverride ?? (await new DesktopSettingsStore({ platform }).read()).execution.agentHost;
  if (executionHost.kind === "native") {
    return Promise.all(
      agentProfiles.map((profile) => detectAgent(profile, platform, executionHost))
    );
  }
  if (platform !== "win32") {
    return Promise.all(
      agentProfiles.map((profile) => detectAgent(profile, platform, executionHost))
    );
  }
  const environment = await detectWslEnvironment(platform);
  if (!environment.available || !environment.distributions.includes(executionHost.distribution)) {
    const reason = environment.distributions.includes(executionHost.distribution)
      ? environment.unavailableReason
      : `WSL distribution '${executionHost.distribution}' is not installed.`;
    return agentProfiles.map((profile) => ({
      ...profile,
      executionHost,
      installed: false,
      version: null,
      unavailableReason: reason
    }));
  }
  let loginPath: string;
  try {
    loginPath = await readWslLoginPath(executionHost.distribution, { platform });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return agentProfiles.map((profile) => ({
      ...profile,
      executionHost,
      installed: false,
      version: null,
      unavailableReason: reason
    }));
  }
  return Promise.all(
    agentProfiles.map((profile) => detectAgent(profile, platform, executionHost, loginPath))
  );
}
