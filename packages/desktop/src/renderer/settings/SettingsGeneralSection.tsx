import { desktopCommandBridge } from "../desktopCommandBridge.js";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { DesktopRuntimeToolAvailability, ProjectPromptPolicy } from "@planweave-ai/runtime";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { AppUpdateSettingsRow } from "./AppUpdateSettingsRow";
import { CliInstallationCard } from "./CliInstallationCard";
import { Switch } from "@/components/ui/switch";
import { SettingsSwitchRow } from "../components/SettingsSwitchRow";
import type { createTranslator, Language } from "../i18n";
import type { AppearanceMode, DesktopSettingsUpdate, DesktopUiSettings } from "../types";
import type { WindowMaterialCapabilities } from "../../shared/windowAppearance";

type SettingsProjectOption = {
  projectId: string;
  name: string;
};

type SettingsGeneralSectionProps = {
  globalPromptAvailable: boolean;
  globalPromptDraft: string;
  globalPromptSaving: boolean;
  language: Language;
  onGlobalPromptDraftChange: (value: string) => void;
  onGlobalPromptSave: () => void;
  onProjectPromptDraftChange: (value: string) => void;
  onProjectPromptSave: () => void;
  onProjectSelect: (projectId: string) => void;
  projectPromptLoading?: boolean;
  projectPromptReadFailed: boolean;
  projectPromptSaving: boolean;
  projectPromptAvailable: boolean;
  projectPromptDraft: string;
  displacedProjectPrompt?: { scope: string; projectName: string; value: string } | null;
  projectPromptPolicy: ProjectPromptPolicy | null | undefined;
  projectPromptPolicyAvailable: boolean;
  projectPromptSaveDisabled: boolean;
  projectSelectorAvailable: boolean;
  projects: SettingsProjectOption[];
  refreshRuntimeTools: () => Promise<void>;
  runtimeTools: DesktopRuntimeToolAvailability;
  selectedProjectId?: string;
  settings: DesktopUiSettings;
  t: ReturnType<typeof createTranslator>;
  updateProjectPromptPolicy?: (patch: Partial<ProjectPromptPolicy>) => Promise<void>;
  updateSettings: (update: DesktopSettingsUpdate) => void;
};

const languageOptions = [
  { value: "zh-CN", label: "简体中文" },
  { value: "en", label: "English" }
] satisfies Array<{ value: Language; label: string }>;

const appearanceOptions = [
  { value: "system", labelKey: "appearanceSystem" },
  { value: "light", labelKey: "appearanceLight" },
  { value: "dark", labelKey: "appearanceDark" }
] satisfies Array<{
  value: AppearanceMode;
  labelKey: "appearanceSystem" | "appearanceLight" | "appearanceDark";
}>;

function isAppearanceMode(value: string): value is AppearanceMode {
  return appearanceOptions.some((option) => option.value === value);
}

function SettingGroup({ children, title }: { children: ReactNode; title: string }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-semibold text-text-strong">{title}</h2>
      <FieldGroup className="gap-0 overflow-hidden rounded-md border border-border/80 bg-surface-raised shadow-sm">
        {children}
      </FieldGroup>
    </section>
  );
}

export function SettingsGeneralSection({
  globalPromptAvailable,
  globalPromptDraft,
  globalPromptSaving,
  language,
  onGlobalPromptDraftChange,
  onGlobalPromptSave,
  onProjectPromptDraftChange,
  onProjectPromptSave,
  onProjectSelect,
  projectPromptLoading,
  projectPromptReadFailed,
  projectPromptSaving,
  projectPromptAvailable,
  projectPromptDraft,
  displacedProjectPrompt,
  projectPromptPolicy,
  projectPromptPolicyAvailable,
  projectPromptSaveDisabled,
  projectSelectorAvailable,
  projects,
  refreshRuntimeTools,
  runtimeTools,
  selectedProjectId,
  settings,
  t,
  updateProjectPromptPolicy,
  updateSettings
}: SettingsGeneralSectionProps) {
  const [windowMaterialCapabilities, setWindowMaterialCapabilities] =
    useState<WindowMaterialCapabilities | null>(null);
  const [planweaveHomeDraft, setPlanweaveHomeDraft] = useState(settings.planweaveHome);
  const cancellingPlanweaveHome = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const windowApi = window.planweaveWindow
      ? desktopCommandBridge(window.planweaveWindow)
      : undefined;
    if (!windowApi?.getWindowMaterialCapabilities) {
      setWindowMaterialCapabilities({ platform: "browser", reason: "supported", supported: true });
      return;
    }
    void windowApi.getWindowMaterialCapabilities().then((capabilities) => {
      if (!cancelled) {
        setWindowMaterialCapabilities(capabilities);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const windowMaterialSupported = windowMaterialCapabilities?.supported !== false;
  useEffect(() => {
    setPlanweaveHomeDraft(settings.planweaveHome);
  }, [settings.planweaveHome]);

  const commitPlanweaveHome = () => {
    if (cancellingPlanweaveHome.current) return;
    const nextHome = planweaveHomeDraft.trim();
    if (nextHome !== settings.planweaveHome) {
      updateSettings({ planweaveHome: nextHome });
    }
  };

  return (
    <section data-testid="settings-section-general" className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-normal text-text-strong">
          {t("settingsGeneral")}
        </h1>
        <p className="mt-1 text-sm text-text-muted">{t("settingsGeneralHint")}</p>
      </div>
      <SettingGroup title={t("interfaceSettings")}>
        <AppUpdateSettingsRow t={t} />
        <Field
          orientation="horizontal"
          className="items-center justify-between gap-4 border-b px-5 py-4 last:border-b-0"
        >
          <FieldContent>
            <FieldLabel className="text-sm font-semibold">{t("language")}</FieldLabel>
            <FieldDescription>{t("languageSettingHint")}</FieldDescription>
          </FieldContent>
          <Select
            value={language}
            onValueChange={(value) => updateSettings({ language: value as Language })}
          >
            <SelectTrigger aria-label={t("language")} className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {languageOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
        <Field
          orientation="horizontal"
          className="items-center justify-between gap-4 border-b px-5 py-4 last:border-b-0"
        >
          <FieldContent>
            <FieldLabel className="text-sm font-semibold">{t("useDarkAppearance")}</FieldLabel>
            <FieldDescription>{t("useDarkAppearanceHint")}</FieldDescription>
          </FieldContent>
          <Select
            value={settings.appearance}
            onValueChange={(value) => {
              if (!isAppearanceMode(value)) {
                throw new Error(`Unsupported appearance mode: ${value}`);
              }
              updateSettings({ appearance: value });
            }}
          >
            <SelectTrigger aria-label={t("useDarkAppearance")} className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {appearanceOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {t(option.labelKey)}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
        <SettingsSwitchRow
          checked={windowMaterialSupported && settings.windowMaterial.enabled}
          disabled={!windowMaterialSupported}
          title={t("enhancedWindowMaterial")}
          description={
            windowMaterialSupported
              ? t("enhancedWindowMaterialHint")
              : t("enhancedWindowMaterialUnavailableHint")
          }
          onCheckedChange={(checked) => updateSettings({ windowMaterial: { enabled: checked } })}
        />
        <SettingsSwitchRow
          checked={settings.reducedMotion}
          title={t("reducedMotion")}
          description={t("reducedMotionHint")}
          onCheckedChange={(checked) => updateSettings({ reducedMotion: checked })}
        />
      </SettingGroup>
      <SettingGroup title={t("workspaceSettings")}>
        <Field
          orientation="horizontal"
          className="items-center justify-between gap-4 border-b px-5 py-4 last:border-b-0"
        >
          <FieldContent>
            <FieldLabel htmlFor="planweave-home" className="text-sm font-semibold">
              {t("planweaveHome")}
            </FieldLabel>
            <FieldDescription>{t("planweaveHomeHint")}</FieldDescription>
          </FieldContent>
          <Input
            id="planweave-home"
            className="w-96 max-w-[45vw]"
            placeholder={t("planweaveHomePlaceholder")}
            value={planweaveHomeDraft}
            onBlur={commitPlanweaveHome}
            onChange={(event) => setPlanweaveHomeDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") {
                event.currentTarget.blur();
              }
              if (event.key === "Escape") {
                cancellingPlanweaveHome.current = true;
                setPlanweaveHomeDraft(settings.planweaveHome);
                event.currentTarget.blur();
                cancellingPlanweaveHome.current = false;
              }
            }}
          />
        </Field>
      </SettingGroup>
      <CliInstallationCard t={t} />
      <SettingGroup title={t("notificationRules")}>
        {[
          { key: "autoRunFailure", label: t("notifyAutoRun"), description: t("notifyAutoRunHint") },
          {
            key: "graphExceptions",
            label: t("notifyGraphExceptions"),
            description: t("notifyGraphExceptionsHint")
          },
          {
            key: "dirtyPrompts",
            label: t("notifyDirtyPrompts"),
            description: t("notifyDirtyPromptsHint")
          },
          {
            key: "fileSyncConflict",
            label: t("notifyFileSync"),
            description: t("notifyFileSyncHint")
          }
        ].map(({ key, label, description }) => (
          <SettingsSwitchRow
            checked={settings.notifications[key as keyof DesktopUiSettings["notifications"]]}
            key={key}
            title={label}
            description={description}
            onCheckedChange={(checked) =>
              updateSettings({
                notifications: {
                  [key]: checked
                }
              })
            }
          />
        ))}
      </SettingGroup>
      <SettingGroup title={t("executionSettings")}>
        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
          <div className="min-w-0 flex-1 basis-64">
            <label htmlFor="tmux-monitoring" className="text-sm font-semibold">
              {t("tmuxMonitoring")}
            </label>
            <p className="mt-1 text-sm text-text-muted">
              {t(
                runtimeTools.tmux.available ? "tmuxMonitoringHint" : "tmuxMonitoringUnavailableHint"
              )}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-4">
            <Button size="sm" variant="outline" onClick={() => void refreshRuntimeTools()}>
              {t("refreshRuntimeTools")}
            </Button>
            <Switch
              id="tmux-monitoring"
              aria-label={t("tmuxMonitoring")}
              checked={runtimeTools.tmux.available && settings.execution.tmuxMonitoring}
              disabled={!runtimeTools.tmux.available}
              onCheckedChange={(checked) =>
                updateSettings({ execution: { tmuxMonitoring: checked } })
              }
            />
          </div>
        </div>
      </SettingGroup>
      <SettingGroup title={t("promptSettings")}>
        <SettingsSwitchRow
          className="border-b-0"
          checked={projectPromptPolicy?.includeGlobalPrompt ?? false}
          disabled={!projectPromptPolicyAvailable}
          title={t("inheritGlobalPrompt")}
          description={
            projectPromptPolicyAvailable
              ? t("inheritGlobalPromptHint")
              : t("inheritGlobalPromptUnavailableHint")
          }
          onCheckedChange={(checked) => {
            void updateProjectPromptPolicy?.({ includeGlobalPrompt: checked });
          }}
        />
        <Field orientation="vertical" className="px-5 py-4">
          <FieldContent>
            <FieldLabel htmlFor="global-prompt" className="text-sm font-semibold">
              {t("globalPrompt")}
            </FieldLabel>
            <FieldDescription>{t("globalPromptHint")}</FieldDescription>
          </FieldContent>
          <Textarea
            aria-label={t("globalPrompt")}
            id="global-prompt"
            className="min-h-44 resize-y font-mono text-xs"
            disabled={!globalPromptAvailable}
            value={globalPromptDraft}
            onChange={(event) => onGlobalPromptDraftChange(event.target.value)}
          />
          <div className="flex justify-end">
            <Button
              size="sm"
              variant="outline"
              disabled={!globalPromptAvailable || globalPromptSaving}
              onClick={onGlobalPromptSave}
            >
              {t("saveGlobalPrompt")}
            </Button>
          </div>
        </Field>
        <Field data-disabled={!projectPromptAvailable} orientation="vertical" className="px-5 py-4">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <FieldContent>
              <FieldLabel htmlFor="project-prompt" className="text-sm font-semibold">
                {t("projectPrompt")}
              </FieldLabel>
              <FieldDescription>
                {projectPromptLoading
                  ? t("loadingProject")
                  : projectPromptReadFailed
                    ? t("projectPromptReadFailed")
                    : projectPromptAvailable
                      ? t("projectPromptHint")
                      : t("projectPromptUnavailableHint")}
              </FieldDescription>
            </FieldContent>
            <Select
              value={selectedProjectId ?? ""}
              disabled={!projectSelectorAvailable}
              onValueChange={onProjectSelect}
            >
              <SelectTrigger aria-label={t("projectPromptProject")} className="w-full sm:w-72">
                <SelectValue placeholder={t("projectMissing")} />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {projects.map((project) => (
                    <SelectItem key={project.projectId} value={project.projectId}>
                      {project.name}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
          {displacedProjectPrompt != null && (
            <div role="alert" className="space-y-2">
              <FieldDescription>
                <strong>{displacedProjectPrompt.projectName}</strong> ·{" "}
                {t("displacedProjectPrompt")}
              </FieldDescription>
              <Textarea
                key={displacedProjectPrompt.scope}
                name="displaced-project-prompt"
                aria-label={t("displacedProjectPrompt")}
                readOnly
                value={displacedProjectPrompt.value}
              />
            </div>
          )}
          <Textarea
            aria-label={t("projectPrompt")}
            id="project-prompt"
            className="min-h-44 resize-y font-mono text-xs"
            disabled={!projectPromptAvailable}
            value={projectPromptDraft}
            onChange={(event) => onProjectPromptDraftChange(event.target.value)}
          />
          <div className="flex justify-end">
            <Button
              size="sm"
              variant="outline"
              disabled={!projectPromptAvailable || projectPromptSaveDisabled}
              aria-busy={projectPromptSaving}
              aria-label={t("saveProjectPrompt")}
              onClick={onProjectPromptSave}
            >
              {projectPromptSaving ? t("saving") : t("saveProjectPrompt")}
            </Button>
          </div>
        </Field>
      </SettingGroup>
      <SettingGroup title={t("developerSettings")}>
        <SettingsSwitchRow
          checked={settings.developerMode}
          title={t("developerMode")}
          description={t("developerModeHint")}
          onCheckedChange={(checked) => updateSettings({ developerMode: checked })}
        />
      </SettingGroup>
    </section>
  );
}
