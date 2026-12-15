import { planweaveHomeIsolation } from "../homeIsolation.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  executionHostSchema,
  type AgentFamily,
  type ExecutionHost,
  type ExecutorProfile,
  type RunnerTransport
} from "../types.js";

export type DesktopAgentKind = AgentFamily;

export type DesktopAcpSessionDefaults = {
  modeId: string | null;
  configOptions: Record<string, string | boolean>;
};

type DesktopAgentRuntimeSetting = {
  enabled?: boolean;
  fullAccess?: boolean;
  acp?: DesktopAcpSessionDefaults;
};

type DesktopAgentSettings = Partial<Record<DesktopAgentKind, DesktopAgentRuntimeSetting>>;

type DesktopAgentRuntimeSettings = {
  agentTransport: RunnerTransport;
  agentHost: ExecutionHost;
  agents: DesktopAgentSettings;
};

const desktopAgentNames = {
  codex: ["codex", "codex-auto"],
  "claude-code": ["claude-code", "claude-code-auto"],
  opencode: ["opencode"],
  pi: ["pi", "pi-auto"],
  grok: ["grok"],
  codebuddy: []
} as const satisfies Record<DesktopAgentKind, readonly string[]>;

const desktopAgentAcpNames = {
  codex: "codex-acp",
  "claude-code": "claude-code-acp",
  opencode: "opencode-acp",
  pi: "pi-acp",
  grok: "grok-acp",
  codebuddy: "codebuddy-acp"
} as const satisfies Record<DesktopAgentKind, string>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function desktopSettingsFile(): string {
  const override = process.env.PLANWEAVE_DESKTOP_SETTINGS_FILE;
  return override
    ? resolve(override)
    : join(homedir(), ".planweave", "config", "desktop-settings.json");
}

function readDesktopAgentSettings(): DesktopAgentRuntimeSettings | null {
  const settingsFile = desktopSettingsFile();
  let raw: string;
  try {
    const isolation = planweaveHomeIsolation();
    const contents = isolation
      ? isolation.profile.readText(settingsFile)
      : readFileSync(settingsFile, "utf8");
    if (contents === undefined) return null;
    raw = contents;
  } catch (caught) {
    if (isRecord(caught) && caught.code === "ENOENT") {
      return null;
    }
    throw caught;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (caught) {
    const reason = caught instanceof Error ? caught.message : String(caught);
    throw new Error(`Desktop settings file contains invalid JSON: ${settingsFile}: ${reason}`);
  }

  if (!isRecord(parsed)) {
    return null;
  }

  const agents: DesktopAgentSettings = {};
  if (isRecord(parsed.agents)) {
    for (const kind of Object.keys(desktopAgentNames) as DesktopAgentKind[]) {
      const value = parsed.agents[kind];
      if (!isRecord(value)) {
        continue;
      }
      agents[kind] = {
        enabled: typeof value.enabled === "boolean" ? value.enabled : undefined,
        fullAccess: typeof value.fullAccess === "boolean" ? value.fullAccess : undefined,
        acp: readAcpSessionDefaults(value.acp)
      };
    }
  }
  const configuredTransport = isRecord(parsed.execution)
    ? parsed.execution.agentTransport
    : undefined;
  const configuredHost = isRecord(parsed.execution)
    ? executionHostSchema.safeParse(parsed.execution.agentHost)
    : null;
  return {
    agentTransport: configuredTransport === "cli" ? "cli" : "acp",
    agentHost: configuredHost?.success ? configuredHost.data : { kind: "native" },
    agents
  };
}

function readAcpSessionDefaults(value: unknown): DesktopAcpSessionDefaults | undefined {
  if (!isRecord(value)) return undefined;
  const modeId = value.modeId === null || typeof value.modeId === "string" ? value.modeId : null;
  const configOptions: Record<string, string | boolean> = {};
  if (isRecord(value.configOptions)) {
    for (const [id, configured] of Object.entries(value.configOptions)) {
      if (id && (typeof configured === "string" || typeof configured === "boolean")) {
        configOptions[id] = configured;
      }
    }
  }
  return { modeId, configOptions };
}

export function selectedDesktopAcpSessionDefaults(kind: string): DesktopAcpSessionDefaults {
  if (!Object.hasOwn(desktopAgentNames, kind)) return { modeId: null, configOptions: {} };
  return (
    readDesktopAgentSettings()?.agents[kind as DesktopAgentKind]?.acp ?? {
      modeId: null,
      configOptions: {}
    }
  );
}

function fullAccessEnabled(settings: DesktopAgentSettings | null, kind: DesktopAgentKind): boolean {
  const agent = settings?.[kind];
  return agent?.enabled === true && agent.fullAccess === true;
}

export function selectedDesktopAgentTransport(): RunnerTransport {
  return readDesktopAgentSettings()?.agentTransport ?? "acp";
}

export function selectedDesktopAgentHost(): ExecutionHost {
  return readDesktopAgentSettings()?.agentHost ?? { kind: "native" };
}

function addArgOnce(args: readonly string[], arg: string): string[] {
  if (args.includes(arg)) {
    return [...args];
  }
  return [arg, ...args];
}

export function applyDesktopAgentSettingsToBuiltinProfiles(
  profiles: Record<string, ExecutorProfile>
): Record<string, ExecutorProfile> {
  const settings = readDesktopAgentSettings() ?? {
    agentTransport: "acp",
    agentHost: { kind: "native" } as const,
    agents: {}
  };

  const next: Record<string, ExecutorProfile> = Object.fromEntries(
    Object.entries(profiles).map(([name, profile]) => [
      name,
      profile.adapter === "agent" ? { ...profile, host: settings.agentHost } : profile
    ])
  );
  if (settings.agentTransport === "acp") {
    for (const kind of Object.keys(desktopAgentAcpNames) as DesktopAgentKind[]) {
      const acpProfile = next[desktopAgentAcpNames[kind]];
      if (acpProfile && desktopAgentNames[kind].length > 0) {
        next[kind] = acpProfile;
      }
    }
  }
  if (settings.agentTransport === "cli" && fullAccessEnabled(settings.agents, "codex")) {
    for (const name of desktopAgentNames.codex) {
      const profile = next[name];
      if (profile?.adapter === "agent" && profile.agent === "codex" && "command" in profile) {
        next[name] = { ...profile, sandbox: "danger-full-access" };
      }
    }
  }
  if (settings.agentTransport === "cli" && fullAccessEnabled(settings.agents, "opencode")) {
    for (const name of desktopAgentNames.opencode) {
      const profile = next[name];
      if (profile?.adapter === "agent" && profile.agent === "opencode" && "command" in profile) {
        next[name] = { ...profile, sandbox: "danger-full-access" };
      }
    }
  }
  if (settings.agentTransport === "cli" && fullAccessEnabled(settings.agents, "claude-code")) {
    for (const name of desktopAgentNames["claude-code"]) {
      const profile = next[name];
      if (profile?.adapter === "agent" && profile.agent === "claude-code" && "command" in profile) {
        next[name] = {
          ...profile,
          args: addArgOnce(profile.args, "--dangerously-skip-permissions")
        };
      }
    }
  }
  if (settings.agentTransport === "cli" && fullAccessEnabled(settings.agents, "grok")) {
    for (const name of desktopAgentNames.grok) {
      const profile = next[name];
      if (profile?.adapter === "agent" && profile.agent === "grok" && "command" in profile) {
        next[name] = { ...profile, args: addArgOnce(profile.args, "--always-approve") };
      }
    }
  }
  return next;
}
