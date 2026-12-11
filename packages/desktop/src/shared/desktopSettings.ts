import type { BlockType, DesktopAgentKind, ExecutionHost } from "@planweave-ai/runtime";
import { z } from "zod";
import {
  parsePersistedWorkspaceCanvasLocator,
  type WorkspaceCanvasLocator
} from "./canvasLocator.js";
import {
  compatibilityPinnedProjectIds,
  legacyDesktopProjectPins,
  normalizeDesktopProjectPins,
  type DesktopProjectPin
} from "./desktopProjectPins.js";

export type AppearanceMode = "system" | "light" | "dark";
export type DesktopSettingsLanguage = "system" | "en" | "zh-CN";
export type DesktopAgentTransport = "cli" | "acp";
export type DesktopAgentHost = ExecutionHost;

export function desktopAgentHostKey(host: DesktopAgentHost): string {
  return host.kind === "wsl" ? `wsl:${host.distribution.trim()}` : host.kind;
}
export type PaletteComponentKey = "task" | "implementation" | "review";
export type FloatingControlPosition = { left: number; top: number };
export type DesktopAcpConfigValue = string | boolean;
export type DesktopAcpAgentSettings = {
  modeId: string | null;
  configOptions: Record<string, DesktopAcpConfigValue>;
};
export type DesktopAcpAgentSettingsPatch = Partial<{
  modeId: DesktopAcpAgentSettings["modeId"];
  configOptions: Record<string, DesktopAcpConfigValue | null>;
}>;

const desktopAgentEndpointPreferenceRemoteSchema = z
  .object({
    kind: z.literal("remote"),
    remoteEndpointId: z.string().trim().min(1)
  })
  .strict();

const desktopAgentEndpointPreferenceLocalSchema = z
  .object({
    kind: z.literal("local"),
    executorName: z.string().trim().min(1)
  })
  .strict();

/** Legacy on-disk shape: remote binding with an executorName snapshot (discarded on parse). */
const desktopAgentEndpointPreferenceLegacySchema = z
  .object({
    executorName: z.string().trim().min(1),
    remoteEndpointId: z.string().trim().min(1)
  })
  .strict()
  .transform(
    (value): z.infer<typeof desktopAgentEndpointPreferenceRemoteSchema> => ({
      kind: "remote",
      remoteEndpointId: value.remoteEndpointId
    })
  );

export const desktopAgentEndpointPreferenceSchema = z.union([
  desktopAgentEndpointPreferenceRemoteSchema,
  desktopAgentEndpointPreferenceLocalSchema,
  desktopAgentEndpointPreferenceLegacySchema
]);

export type DesktopAgentEndpointPreference =
  | z.infer<typeof desktopAgentEndpointPreferenceRemoteSchema>
  | z.infer<typeof desktopAgentEndpointPreferenceLocalSchema>;

export type DesktopUiSettings = {
  runtimePath: string;
  planweaveHome: string;
  defaultExecutor: string;
  developerMode: boolean;
  appearance: AppearanceMode;
  reducedMotion: boolean;
  language: DesktopSettingsLanguage;
  pinnedProjectIds: string[];
  projectPins?: DesktopProjectPin[];
  readNotificationIds: string[];
  lastOpenedWorkspaceLocator: WorkspaceCanvasLocator | null;
  notifications: {
    autoRunFailure: boolean;
    graphExceptions: boolean;
    dirtyPrompts: boolean;
    fileSyncConflict: boolean;
  };
  execution: {
    tmuxMonitoring: boolean;
    agentTransport: DesktopAgentTransport;
    agentEndpointPreferences: Record<string, DesktopAgentEndpointPreference>;
    agentHost: DesktopAgentHost;
  };
  windowMaterial: {
    enabled: boolean;
  };
  layout: {
    leftSidebar: {
      collapsed: boolean;
      width: number;
    };
    rightSidebar: {
      collapsed: boolean;
      width: number;
    };
    autoRunControl: {
      position: FloatingControlPosition | null;
    };
    collaborationScope: {
      collapsed: boolean;
      expandedProjectIds: string[];
    };
  };
  review: {
    pipelineEnabled: boolean;
    strictReview: boolean;
    feedbackLoop: boolean;
    autoAppendReviewBlock: boolean;
  };
  palette: {
    visible: Record<PaletteComponentKey, boolean>;
    defaultBlockSet: BlockType[];
    dragHint: boolean;
  };
  agents: Record<
    DesktopAgentKind,
    {
      enabled: boolean;
      fullAccess: boolean;
      acp: DesktopAcpAgentSettings;
    }
  >;
};

export type DesktopSettingsPatch = Partial<{
  runtimePath: string;
  planweaveHome: string;
  defaultExecutor: string;
  developerMode: boolean;
  appearance: AppearanceMode;
  reducedMotion: boolean;
  language: DesktopSettingsLanguage;
  pinnedProjectIds: string[];
  projectPins: DesktopProjectPin[];
  readNotificationIds: string[];
  lastOpenedWorkspaceLocator: WorkspaceCanvasLocator | null;
  notifications: Partial<DesktopUiSettings["notifications"]>;
  execution: Partial<DesktopUiSettings["execution"]>;
  windowMaterial: Partial<DesktopUiSettings["windowMaterial"]>;
  layout: Partial<{
    leftSidebar: Partial<DesktopUiSettings["layout"]["leftSidebar"]>;
    rightSidebar: Partial<DesktopUiSettings["layout"]["rightSidebar"]>;
    autoRunControl: Partial<DesktopUiSettings["layout"]["autoRunControl"]>;
    collaborationScope: Partial<DesktopUiSettings["layout"]["collaborationScope"]>;
  }>;
  review: Partial<DesktopUiSettings["review"]>;
  palette: Partial<{
    visible: Partial<Record<PaletteComponentKey, boolean>>;
    defaultBlockSet: BlockType[];
    dragHint: boolean;
  }>;
  agents: Partial<
    Record<
      DesktopAgentKind,
      Partial<{ enabled: boolean; fullAccess: boolean; acp: DesktopAcpAgentSettingsPatch }>
    >
  >;
}>;

export const desktopSettingsKey = "planweave.desktop.settings.v1";
export const legacyDesktopSettingsKey = desktopSettingsKey;
export const legacyDesktopSettingsMigrationMarkerKey = "planweave.desktop.settings.migrated.v1";

export const desktopSettingsInvokeChannels = {
  getDesktopSettings: "planweave-desktop-settings:getDesktopSettings",
  saveDesktopSettings: "planweave-desktop-settings:saveDesktopSettings",
  migrateLegacyDesktopSettings: "planweave-desktop-settings:migrateLegacyDesktopSettings"
} as const;

export const desktopAgentHostChangedChannel = "planweave-desktop-settings:agentHostChanged";

export type PlanWeaveDesktopSettingsApi = {
  getDesktopSettings: () => Promise<DesktopUiSettings>;
  saveDesktopSettings: (
    patch: DesktopSettingsPatch,
    expectedAgentHost?: DesktopAgentHost
  ) => Promise<DesktopUiSettings>;
  migrateLegacyDesktopSettings: (payload: unknown) => Promise<DesktopUiSettings>;
  onAgentHostChanged: (callback: (agentHost: DesktopAgentHost) => void) => () => void;
};

export const desktopSidebarWidthBounds = {
  left: { min: 220, max: 520, defaultValue: 280 },
  right: { min: 240, max: 520, defaultValue: 300 }
} as const;

export const defaultDesktopSettings: DesktopUiSettings = {
  runtimePath: "",
  planweaveHome: "",
  defaultExecutor: "",
  developerMode: false,
  appearance: "system",
  reducedMotion: false,
  language: "zh-CN",
  pinnedProjectIds: [],
  readNotificationIds: [],
  lastOpenedWorkspaceLocator: null,
  notifications: {
    autoRunFailure: true,
    graphExceptions: true,
    dirtyPrompts: true,
    fileSyncConflict: true
  },
  execution: {
    tmuxMonitoring: true,
    agentTransport: "acp",
    agentEndpointPreferences: {},
    agentHost: { kind: "native" }
  },
  windowMaterial: {
    enabled: false
  },
  layout: {
    leftSidebar: {
      collapsed: false,
      width: desktopSidebarWidthBounds.left.defaultValue
    },
    rightSidebar: {
      collapsed: false,
      width: desktopSidebarWidthBounds.right.defaultValue
    },
    autoRunControl: {
      position: null
    },
    collaborationScope: {
      collapsed: true,
      expandedProjectIds: []
    }
  },
  review: {
    pipelineEnabled: true,
    strictReview: true,
    feedbackLoop: true,
    autoAppendReviewBlock: true
  },
  palette: {
    visible: {
      task: true,
      implementation: true,
      review: true
    },
    defaultBlockSet: ["implementation"],
    dragHint: true
  },
  agents: {
    codex: {
      enabled: false,
      fullAccess: false,
      acp: { modeId: null, configOptions: {} }
    },
    "claude-code": {
      enabled: false,
      fullAccess: false,
      acp: { modeId: null, configOptions: {} }
    },
    opencode: {
      enabled: false,
      fullAccess: false,
      acp: { modeId: null, configOptions: {} }
    },
    pi: {
      enabled: false,
      fullAccess: false,
      acp: { modeId: null, configOptions: {} }
    },
    grok: {
      enabled: false,
      fullAccess: false,
      acp: { modeId: null, configOptions: {} }
    },
    codebuddy: {
      enabled: false,
      fullAccess: false,
      acp: { modeId: null, configOptions: {} }
    }
  }
};

function mergeAcpConfigOptions(
  current: DesktopAcpAgentSettings["configOptions"],
  patch: DesktopAcpAgentSettingsPatch["configOptions"]
): DesktopAcpAgentSettings["configOptions"] {
  if (!patch) return { ...current };
  const configOptions = { ...current, ...patch };
  return Object.fromEntries(
    Object.entries(configOptions).filter(
      (entry): entry is [string, DesktopAcpConfigValue] => entry[1] !== null
    )
  );
}

export function mergeDesktopSettings(
  current: DesktopUiSettings,
  patch: DesktopSettingsPatch
): DesktopUiSettings {
  const home = patch.planweaveHome ?? current.planweaveHome;
  const pins =
    patch.projectPins ??
    current.projectPins ??
    legacyDesktopProjectPins(patch.pinnedProjectIds ?? current.pinnedProjectIds, home);
  return {
    ...current,
    ...patch,
    ...(pins ? { projectPins: pins } : {}),
    pinnedProjectIds: pins
      ? compatibilityPinnedProjectIds(pins, home)
      : (patch.pinnedProjectIds ?? current.pinnedProjectIds),
    readNotificationIds: patch.readNotificationIds ?? current.readNotificationIds,
    notifications: {
      ...current.notifications,
      ...patch.notifications
    },
    execution: {
      ...current.execution,
      ...patch.execution
    },
    windowMaterial: {
      ...current.windowMaterial,
      ...patch.windowMaterial
    },
    layout: {
      ...current.layout,
      ...patch.layout,
      leftSidebar: {
        ...current.layout.leftSidebar,
        ...patch.layout?.leftSidebar
      },
      rightSidebar: {
        ...current.layout.rightSidebar,
        ...patch.layout?.rightSidebar
      },
      autoRunControl: {
        ...current.layout.autoRunControl,
        ...patch.layout?.autoRunControl
      },
      collaborationScope: {
        ...current.layout.collaborationScope,
        ...patch.layout?.collaborationScope
      }
    },
    review: {
      ...current.review,
      ...patch.review
    },
    palette: {
      ...current.palette,
      ...patch.palette,
      visible: {
        ...current.palette.visible,
        ...patch.palette?.visible
      }
    },
    agents: {
      codex: {
        ...current.agents.codex,
        ...patch.agents?.codex,
        acp: {
          ...current.agents.codex.acp,
          ...patch.agents?.codex?.acp,
          configOptions: mergeAcpConfigOptions(
            current.agents.codex.acp.configOptions,
            patch.agents?.codex?.acp?.configOptions
          )
        }
      },
      "claude-code": {
        ...current.agents["claude-code"],
        ...patch.agents?.["claude-code"],
        acp: {
          ...current.agents["claude-code"].acp,
          ...patch.agents?.["claude-code"]?.acp,
          configOptions: mergeAcpConfigOptions(
            current.agents["claude-code"].acp.configOptions,
            patch.agents?.["claude-code"]?.acp?.configOptions
          )
        }
      },
      opencode: {
        ...current.agents.opencode,
        ...patch.agents?.opencode,
        acp: {
          ...current.agents.opencode.acp,
          ...patch.agents?.opencode?.acp,
          configOptions: mergeAcpConfigOptions(
            current.agents.opencode.acp.configOptions,
            patch.agents?.opencode?.acp?.configOptions
          )
        }
      },
      pi: {
        ...current.agents.pi,
        ...patch.agents?.pi,
        acp: {
          ...current.agents.pi.acp,
          ...patch.agents?.pi?.acp,
          configOptions: mergeAcpConfigOptions(
            current.agents.pi.acp.configOptions,
            patch.agents?.pi?.acp?.configOptions
          )
        }
      },
      grok: {
        ...current.agents.grok,
        ...patch.agents?.grok,
        acp: {
          ...current.agents.grok.acp,
          ...patch.agents?.grok?.acp,
          configOptions: mergeAcpConfigOptions(
            current.agents.grok.acp.configOptions,
            patch.agents?.grok?.acp?.configOptions
          )
        }
      },
      codebuddy: {
        ...current.agents.codebuddy,
        ...patch.agents?.codebuddy,
        acp: {
          ...current.agents.codebuddy.acp,
          ...patch.agents?.codebuddy?.acp,
          configOptions: mergeAcpConfigOptions(
            current.agents.codebuddy.acp.configOptions,
            patch.agents?.codebuddy?.acp?.configOptions
          )
        }
      }
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAppearanceMode(value: unknown): value is AppearanceMode {
  return value === "system" || value === "light" || value === "dark";
}

function isLanguage(value: unknown): value is DesktopUiSettings["language"] {
  return value === "system" || value === "en" || value === "zh-CN";
}

function isAgentTransport(value: unknown): value is DesktopAgentTransport {
  return value === "cli" || value === "acp";
}

function normalizeAgentHost(value: unknown): DesktopAgentHost | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === "native") return { kind: "native" };
  if (
    value.kind === "wsl" &&
    typeof value.distribution === "string" &&
    value.distribution.trim().length > 0 &&
    value.distribution.trim().length <= 256
  ) {
    return { kind: "wsl", distribution: value.distribution.trim() };
  }
  return undefined;
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value
    : undefined;
}

function agentEndpointPreferences(
  value: unknown
): Record<string, DesktopAgentEndpointPreference> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value).flatMap(([key, preference]) => {
    if (!key) return [];
    const parsed = desktopAgentEndpointPreferenceSchema.safeParse(preference);
    if (!parsed.success) return [];
    return [[key, parsed.data] as const];
  });
  return Object.fromEntries(entries);
}

function booleanField<T extends Record<string, boolean>>(
  defaults: T,
  source: unknown
): Partial<T> | undefined {
  if (!isRecord(source)) {
    return undefined;
  }
  let hasValidField = false;
  const next: Partial<T> = {};
  for (const key of Object.keys(defaults) as Array<keyof T>) {
    const value = source[key as string];
    if (typeof value === "boolean") {
      next[key] = value as T[keyof T];
      hasValidField = true;
    }
  }
  return hasValidField ? next : undefined;
}

function validPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function validNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function normalizeAcpAgentSettings(source: unknown): DesktopAcpAgentSettingsPatch | undefined {
  if (!isRecord(source)) return undefined;
  const configOptions = isRecord(source.configOptions)
    ? Object.fromEntries(
        Object.entries(source.configOptions).filter(
          (entry): entry is [string, DesktopAcpConfigValue | null] =>
            entry[0] !== "" &&
            entry[0] !== "__proto__" &&
            (entry[1] === null || typeof entry[1] === "string" || typeof entry[1] === "boolean")
        )
      )
    : undefined;
  const hasModeId = source.modeId === null || typeof source.modeId === "string";
  if (!hasModeId && !configOptions) return undefined;
  return {
    ...(source.modeId === null || typeof source.modeId === "string"
      ? { modeId: source.modeId }
      : {}),
    ...(configOptions ? { configOptions } : {})
  };
}

function normalizeSidebarLayout(
  bounds: { min: number; max: number },
  source: unknown
): Partial<DesktopUiSettings["layout"]["leftSidebar"]> | undefined {
  if (!isRecord(source)) {
    return undefined;
  }
  const next: Partial<DesktopUiSettings["layout"]["leftSidebar"]> = {};
  let hasValidField = false;
  if (typeof source.collapsed === "boolean") {
    next.collapsed = source.collapsed;
    hasValidField = true;
  }
  if (validPositiveNumber(source.width)) {
    next.width = Math.min(bounds.max, Math.max(bounds.min, Math.round(source.width)));
    hasValidField = true;
  }
  return hasValidField ? next : undefined;
}

function normalizeFloatingControlPosition(
  source: unknown
): FloatingControlPosition | null | undefined {
  if (source === null) {
    return null;
  }
  if (!isRecord(source)) {
    return undefined;
  }
  return validNonNegativeNumber(source.left) && validNonNegativeNumber(source.top)
    ? { left: source.left, top: source.top }
    : undefined;
}

export function normalizeDesktopSettingsPatch(value: unknown): DesktopSettingsPatch {
  if (!isRecord(value)) {
    return {};
  }
  const patch: DesktopSettingsPatch = {};

  if (typeof value.runtimePath === "string") {
    patch.runtimePath = value.runtimePath;
  }
  if (typeof value.planweaveHome === "string") {
    patch.planweaveHome = value.planweaveHome.trim();
  }
  if (typeof value.defaultExecutor === "string") {
    patch.defaultExecutor = value.defaultExecutor;
  }
  if (typeof value.developerMode === "boolean") {
    patch.developerMode = value.developerMode;
  }
  if (isAppearanceMode(value.appearance)) {
    patch.appearance = value.appearance;
  }
  if (typeof value.reducedMotion === "boolean") {
    patch.reducedMotion = value.reducedMotion;
  }
  if (isLanguage(value.language)) {
    patch.language = value.language;
  }
  patch.pinnedProjectIds = stringArray(value.pinnedProjectIds) ?? patch.pinnedProjectIds;
  if (Object.hasOwn(value, "projectPins")) {
    patch.projectPins = normalizeDesktopProjectPins(value.projectPins);
  }
  patch.readNotificationIds = stringArray(value.readNotificationIds) ?? patch.readNotificationIds;
  if (Object.hasOwn(value, "lastOpenedWorkspaceLocator")) {
    patch.lastOpenedWorkspaceLocator = parsePersistedWorkspaceCanvasLocator(
      value.lastOpenedWorkspaceLocator
    );
  }

  const notifications = booleanField(defaultDesktopSettings.notifications, value.notifications);
  if (notifications) {
    patch.notifications = notifications;
  }
  if (isRecord(value.execution)) {
    const execution = booleanField(
      { tmuxMonitoring: defaultDesktopSettings.execution.tmuxMonitoring },
      value.execution
    );
    const agentTransport = isAgentTransport(value.execution.agentTransport)
      ? value.execution.agentTransport
      : undefined;
    const endpointPreferences = agentEndpointPreferences(value.execution.agentEndpointPreferences);
    const agentHost = normalizeAgentHost(value.execution.agentHost);
    if (execution || agentTransport || endpointPreferences || agentHost) {
      patch.execution = {
        ...execution,
        ...(agentTransport ? { agentTransport } : {}),
        ...(endpointPreferences ? { agentEndpointPreferences: endpointPreferences } : {}),
        ...(agentHost ? { agentHost } : {})
      };
    }
  }
  const windowMaterial = booleanField(defaultDesktopSettings.windowMaterial, value.windowMaterial);
  if (windowMaterial) {
    patch.windowMaterial = windowMaterial;
  }

  if (isRecord(value.layout)) {
    const leftSidebar = normalizeSidebarLayout(
      desktopSidebarWidthBounds.left,
      value.layout.leftSidebar
    );
    const rightSidebar = normalizeSidebarLayout(
      desktopSidebarWidthBounds.right,
      value.layout.rightSidebar
    );
    const autoRunPosition = isRecord(value.layout.autoRunControl)
      ? normalizeFloatingControlPosition(value.layout.autoRunControl.position)
      : undefined;
    const collaborationScopeSource = isRecord(value.layout.collaborationScope)
      ? value.layout.collaborationScope
      : undefined;
    const legacyCollaborationScope =
      collaborationScopeSource !== undefined &&
      Object.hasOwn(collaborationScopeSource, "collapsedProjectIds") &&
      !Object.hasOwn(collaborationScopeSource, "expandedProjectIds");
    const expandedProjectIds = collaborationScopeSource
      ? stringArray(collaborationScopeSource.expandedProjectIds)
      : undefined;
    const collaborationScope =
      collaborationScopeSource && !legacyCollaborationScope
        ? {
            ...(typeof collaborationScopeSource.collapsed === "boolean"
              ? { collapsed: collaborationScopeSource.collapsed }
              : {}),
            ...(expandedProjectIds ? { expandedProjectIds: [...new Set(expandedProjectIds)] } : {})
          }
        : undefined;
    const hasCollaborationScope =
      collaborationScope !== undefined && Object.keys(collaborationScope).length > 0;
    if (leftSidebar || rightSidebar || autoRunPosition !== undefined || hasCollaborationScope) {
      patch.layout = {};
      if (leftSidebar) {
        patch.layout.leftSidebar = leftSidebar;
      }
      if (rightSidebar) {
        patch.layout.rightSidebar = rightSidebar;
      }
      if (autoRunPosition !== undefined) {
        patch.layout.autoRunControl = { position: autoRunPosition };
      }
      if (hasCollaborationScope) {
        patch.layout.collaborationScope = collaborationScope;
      }
    }
  }

  const review = booleanField(defaultDesktopSettings.review, value.review);
  if (review) {
    patch.review = review;
  }

  if (isRecord(value.palette)) {
    const visible = booleanField(defaultDesktopSettings.palette.visible, value.palette.visible);
    const defaultBlockSet =
      Array.isArray(value.palette.defaultBlockSet) &&
      value.palette.defaultBlockSet.every(
        (item): item is BlockType => item === "implementation" || item === "review"
      )
        ? value.palette.defaultBlockSet
        : undefined;
    if (visible || defaultBlockSet || typeof value.palette.dragHint === "boolean") {
      patch.palette = {};
      if (visible) {
        patch.palette.visible = visible;
      }
      if (defaultBlockSet) {
        patch.palette.defaultBlockSet = defaultBlockSet;
      }
      if (typeof value.palette.dragHint === "boolean") {
        patch.palette.dragHint = value.palette.dragHint;
      }
    }
  }

  if (isRecord(value.agents)) {
    const agents: DesktopSettingsPatch["agents"] = {};
    let hasValidAgent = false;
    for (const kind of Object.keys(defaultDesktopSettings.agents) as Array<
      keyof DesktopUiSettings["agents"]
    >) {
      const source = value.agents[kind];
      const agent = booleanField({ enabled: false, fullAccess: false }, source);
      const acp = isRecord(source) ? normalizeAcpAgentSettings(source.acp) : undefined;
      if (agent || acp) {
        agents[kind] = { ...agent, ...(acp ? { acp } : {}) };
        hasValidAgent = true;
      }
    }
    if (hasValidAgent) {
      patch.agents = agents;
    }
  }

  return patch;
}

export function normalizeDesktopSettings(value: unknown): DesktopUiSettings {
  return mergeDesktopSettings(defaultDesktopSettings, normalizeDesktopSettingsPatch(value));
}

export function parseLegacyDesktopSettingsPayload(payload: unknown): unknown {
  if (typeof payload !== "string") {
    return payload;
  }
  return JSON.parse(payload) as unknown;
}

export function normalizeLegacyDesktopSettingsPayload(payload: unknown): DesktopUiSettings {
  return normalizeDesktopSettings(parseLegacyDesktopSettingsPayload(payload));
}

export function visibleBlockSet(settings: DesktopUiSettings): BlockType[] {
  const configured = settings.palette.defaultBlockSet.filter(
    (type): type is BlockType =>
      (["implementation", "review"] as BlockType[]).includes(type) && settings.palette.visible[type]
  );
  return configured.length > 0 ? configured : ["implementation"];
}
