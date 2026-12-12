import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type {
  DesktopAgentDetection,
  DesktopGraphViewModel,
  DesktopProjectSummary,
  DesktopRuntimeToolAvailability,
  ProjectPromptPolicy
} from "@planweave-ai/runtime";
import { ScrollArea } from "@/components/ui/scroll-area";
import { compareProjectInstances } from "@planweave-ai/runtime/browser";
import { projectIdentityKey } from "../hooks/projectRenameIdentity";
import { usePromptDraft } from "../hooks/usePromptDraft";
import { SettingsComponentsSection } from "../settings/SettingsComponentsSection";
import { SettingsGeneralSection } from "../settings/SettingsGeneralSection";
import { SettingsNav } from "../settings/SettingsNav";
import type { SettingsSection } from "../settings/SettingsNav";
import { SettingsMcpSection } from "../settings/SettingsMcpSection";
import { SettingsProjectDoctorSection } from "../settings/SettingsProjectDoctorSection";
import { SettingsReviewSection } from "../settings/SettingsReviewSection";
import { SettingsConnectionsSection } from "../settings/SettingsConnectionsSection";
import {
  consumeSettingsConnectionsTab,
  peekSettingsConnectionsTab
} from "../settings/settingsEntry";
import { SettingsSecuritySection } from "../settings/SettingsSecuritySection";
import type { createTranslator, Language } from "../i18n";
import type {
  AppView,
  DesktopSettingsUpdate,
  DesktopUiSettings,
  PersistDesktopSettings
} from "../types";

type SettingsViewProps = {
  agentDetectionRefreshing: boolean;
  agents: DesktopAgentDetection[];
  graph: DesktopGraphViewModel | null;
  globalPromptMarkdown?: string | null;
  language: Language;
  refreshAgentDetections: () => Promise<void>;
  refreshRuntimeTools: () => Promise<void>;
  runtimeTools: DesktopRuntimeToolAvailability;
  projects?: DesktopProjectSummary[];
  selectedCanvasId?: string | null;
  selectedProject?: DesktopProjectSummary | null;
  loadProject?: (project: DesktopProjectSummary) => Promise<void>;
  setActiveView: Dispatch<SetStateAction<AppView>>;
  setError?: (message: string | null) => void;
  settings: DesktopUiSettings;
  awaitingReplacementPrompt?: boolean;
  projectPromptSaveReady?: boolean;
  projectPromptMarkdown?: string | null;
  projectPromptPolicy?: ProjectPromptPolicy | null;
  t: ReturnType<typeof createTranslator>;
  updateProjectPrompt?: (markdown: string) => Promise<boolean>;
  updateProjectPromptPolicy?: (patch: Partial<ProjectPromptPolicy>) => Promise<void>;
  updateGlobalPrompt?: (markdown: string) => Promise<boolean>;
  updateSettings: (update: DesktopSettingsUpdate) => void;
  updateSettingsAndWait: PersistDesktopSettings;
};

export function SettingsView({
  graph,
  globalPromptMarkdown,
  language,
  refreshRuntimeTools,
  runtimeTools,
  projects = [],
  selectedProject,
  loadProject,
  setActiveView,
  setError = () => undefined,
  settings,
  awaitingReplacementPrompt,
  projectPromptSaveReady,
  projectPromptMarkdown,
  projectPromptPolicy,
  t,
  updateProjectPrompt,
  updateProjectPromptPolicy,
  updateGlobalPrompt,
  updateSettings
}: SettingsViewProps) {
  const [queuedConnectionsTab] = useState(() => peekSettingsConnectionsTab());
  const [section, setSection] = useState<SettingsSection>(
    queuedConnectionsTab ? "connections" : "general"
  );
  useEffect(() => {
    consumeSettingsConnectionsTab();
  }, []);
  const home = settings.planweaveHome;
  const scope = JSON.stringify([home, selectedProject && projectIdentityKey(selectedProject)]);
  const projectDraft = usePromptDraft(scope, projectPromptMarkdown, updateProjectPrompt);
  const previous = useRef({ home, scope, selectedProject, projectDraft });
  const [displacedDraft, setDisplacedDraft] = useState<{
    home: string;
    scope: string;
    projectName: string;
    value: string;
  } | null>(null);
  useLayoutEffect(() => {
    const last = previous.current;
    if (last.home !== home) setDisplacedDraft(null);
    else if (
      last.scope !== scope &&
      last.projectDraft.dirty &&
      last.selectedProject &&
      (!selectedProject ||
        selectedProject.rootPath === last.selectedProject.rootPath ||
        compareProjectInstances(selectedProject, last.selectedProject) === "moved")
    ) {
      setDisplacedDraft({
        home,
        scope: last.scope,
        projectName: last.selectedProject.name,
        value: last.projectDraft.draft
      });
    }
    previous.current = { home, scope, selectedProject, projectDraft };
  }, [home, scope, selectedProject, projectDraft]);
  const globalDraft = usePromptDraft(
    settings.planweaveHome,
    globalPromptMarkdown ?? null,
    updateGlobalPrompt
  );
  const settingsViewportRef = useRef<HTMLDivElement>(null);
  const projectPromptAvailable = Boolean(
    selectedProject && updateProjectPrompt && !awaitingReplacementPrompt
  );
  const projectPromptSaveDisabled =
    !projectPromptAvailable ||
    projectPromptMarkdown === undefined ||
    projectDraft.saving ||
    (!projectDraft.dirty && !projectPromptSaveReady);
  const projectPromptPolicyAvailable = Boolean(
    selectedProject && projectPromptPolicy && updateProjectPromptPolicy
  );
  const projectSelectorAvailable = projects.length > 0 && Boolean(loadProject);

  useEffect(() => {
    if (!settings.developerMode && section === "project-doctor") {
      setSection("general");
    }
  }, [section, settings.developerMode]);

  const resetSettingsViewport = useCallback(() => {
    const viewport = settingsViewportRef.current;
    if (!viewport) return;
    viewport.scrollTop = 0;
  }, []);

  const selectProject = (projectId: string) => {
    const project = projects.find((item) => item.projectId === projectId);
    if (project) {
      void loadProject?.(project);
    }
  };

  return (
    <main className="flex h-full min-h-0 text-text">
      <SettingsNav
        developerMode={settings.developerMode}
        section={section}
        setSection={setSection}
        onBackToApp={() => setActiveView("graph")}
        t={t}
      />
      <section className="relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-l-xl bg-app-shell text-text">
        <div className="app-drag-region h-11 shrink-0 border-b border-border/80 bg-app-topbar" />
        <ScrollArea
          className="min-h-0 min-w-0 flex-1 bg-app-canvas"
          viewportRef={settingsViewportRef}
          viewportClassName="h-full [overflow-anchor:none] [&>div]:!block [&>div]:!min-h-full [&>div]:!w-full"
        >
          <div className="mx-auto flex w-full max-w-5xl flex-col gap-8 px-12 py-10 pb-16">
            {section === "general" ? (
              <SettingsGeneralSection
                globalPromptAvailable={Boolean(updateGlobalPrompt)}
                globalPromptDraft={globalDraft.draft}
                globalPromptSaving={globalDraft.saving}
                language={language}
                onGlobalPromptDraftChange={globalDraft.edit}
                onGlobalPromptSave={globalDraft.save}
                onProjectPromptDraftChange={(value) => {
                  if (projectPromptAvailable) projectDraft.edit(value);
                }}
                projectPromptLoading={Boolean(
                  selectedProject && projectPromptMarkdown === undefined
                )}
                projectPromptReadFailed={Boolean(selectedProject && projectPromptMarkdown === null)}
                projectPromptSaving={projectDraft.saving}
                onProjectPromptSave={() => {
                  if (!projectPromptSaveDisabled && projectDraft.dirty) void projectDraft.save();
                }}
                onProjectSelect={selectProject}
                projectPromptAvailable={projectPromptAvailable}
                projectPromptDraft={projectDraft.draft}
                displacedProjectPrompt={displacedDraft?.home === home ? displacedDraft : null}
                projectPromptPolicy={projectPromptPolicy}
                projectPromptPolicyAvailable={projectPromptPolicyAvailable}
                projectPromptSaveDisabled={projectPromptSaveDisabled}
                projectSelectorAvailable={projectSelectorAvailable}
                projects={projects}
                refreshRuntimeTools={refreshRuntimeTools}
                runtimeTools={runtimeTools}
                selectedProjectId={selectedProject?.projectId}
                settings={settings}
                t={t}
                updateProjectPromptPolicy={updateProjectPromptPolicy}
                updateSettings={updateSettings}
              />
            ) : null}
            {section === "components" ? (
              <SettingsComponentsSection
                settings={settings}
                t={t}
                updateSettings={updateSettings}
              />
            ) : null}
            {section === "review" ? (
              <SettingsReviewSection
                graph={graph}
                settings={settings}
                t={t}
                updateSettings={updateSettings}
              />
            ) : null}
            {settings.developerMode && section === "project-doctor" ? (
              <SettingsProjectDoctorSection
                selectedProject={selectedProject ?? null}
                setError={setError}
                t={t}
              />
            ) : null}
            {section === "mcp" ? <SettingsMcpSection setError={setError} t={t} /> : null}
            {section === "connections" ? (
              <SettingsConnectionsSection
                t={t}
                initialTab={queuedConnectionsTab ?? "server"}
                onTabChange={resetSettingsViewport}
              />
            ) : null}
            {section === "security" ? <SettingsSecuritySection t={t} /> : null}
          </div>
        </ScrollArea>
      </section>
    </main>
  );
}
