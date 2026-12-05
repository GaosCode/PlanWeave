import type { CaptureDesktopErrorClear } from "./hooks/useDesktopErrorState";
import type { DesktopAgentDetection, DesktopRuntimeToolAvailability } from "@planweave-ai/runtime";
import type { RefreshAgentDetections } from "./hooks/useDetectedAgents";
import type { Dispatch, SetStateAction } from "react";
import type { createTranslator } from "./i18n";
import type {
  AppView,
  DesktopSettingsUpdate,
  DesktopUiSettings,
  FloatingControlPosition,
  PersistDesktopSettings
} from "./types";
import type { AppViewHistoryController } from "./hooks/useAppViewHistory";

type LayoutSettingsPatch = {
  leftSidebar?: Partial<DesktopUiSettings["layout"]["leftSidebar"]>;
  rightSidebar?: Partial<DesktopUiSettings["layout"]["rightSidebar"]>;
  autoRunControl?: Partial<DesktopUiSettings["layout"]["autoRunControl"]> & {
    position?: FloatingControlPosition | null;
  };
  collaborationScope?: Partial<DesktopUiSettings["layout"]["collaborationScope"]>;
};

export type ProjectWorkspaceShellInput = {
  captureErrorClear: CaptureDesktopErrorClear;
  captureViewNavigation: () => () => boolean;
  activeView: AppView;
  appHistory: AppViewHistoryController;
  agentDetectionRefreshing: boolean;
  agentDetectionError?: string | null;
  agentDetections: DesktopAgentDetection[];
  globalPromptMarkdown: string | null;
  language: DesktopUiSettings["language"];
  refreshAgentDetections: RefreshAgentDetections;
  refreshRuntimeTools: () => Promise<void>;
  refreshSettings: () => void;
  runtimeTools: DesktopRuntimeToolAvailability;
  setActiveView: Dispatch<SetStateAction<AppView>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setSuccessMessage: Dispatch<SetStateAction<string | null>>;
  settings: DesktopUiSettings;
  settingsHydrated: boolean;
  t: ReturnType<typeof createTranslator>;
  updateLayoutSettings: (patch: LayoutSettingsPatch) => void;
  updateGlobalPrompt: (markdown: string) => Promise<boolean>;
  updateSettings: (update: DesktopSettingsUpdate) => void;
  updateSettingsAndWait: PersistDesktopSettings;
};
