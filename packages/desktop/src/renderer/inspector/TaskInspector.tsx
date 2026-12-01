import { useId, useMemo, useRef } from "react";
import type { CSSProperties } from "react";
import type {
  DesktopBlockPreview,
  DesktopCanvasReference,
  DesktopGraphViewModel,
  DesktopTaskDetail
} from "@planweave-ai/runtime";
import { RefreshCwIcon, XIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { TaskInspectorPrompt, type SaveInspectorPrompt } from "./TaskInspectorPrompt";
import { cn } from "@/lib/utils";
import { formatAgentEndpointFleetCatalogError } from "../collaboration/formatAgentEndpointFleetCatalogError";
import { AgentEndpointSelect } from "../collaboration/AgentEndpointSelect";
import { isUnassignedAgentEndpointSelectionId } from "../collaboration/agentEndpointPreferences";
import { formatAgentEndpointUnavailableReason } from "../collaboration/formatAgentEndpointUnavailableReason";
import type { AvailableAgentEndpoint } from "../collaboration/agentEndpointViewModel";
import { useExecutorPreflight } from "../hooks/useExecutorPreflight";
import type { createTranslator } from "../i18n";
import { AssigneeInspectorField } from "../team/AssigneeInspectorField";
import { WorkItemCollaborationPanel } from "../team/WorkItemCollaborationPanel";
import { statusVariant } from "../viewHelpers";

type TaskInspectorProps = {
  agentEndpointCatalogErrorCode?: string | null;
  agentEndpoints?: readonly AvailableAgentEndpoint[];
  canvasRef?: DesktopCanvasReference | null;
  className?: string;
  error: string | null;
  graph: DesktopGraphViewModel | null;
  onAgentEndpointChange?: (endpointId: string) => void;
  onClose: () => void;
  onRefreshAgentEndpoints?: () => Promise<void>;
  refreshingAgentEndpoints?: boolean;
  saveSelectedTaskPrompt: SaveInspectorPrompt;
  titleDraft: string;
  titleSaveError?: string;
  changeSelectedTaskTitle: (value: string, displayedTitle: string) => void;
  saveSelectedTaskTitle: () => Promise<void>;
  retrySelectedTaskTitle: () => Promise<void>;
  selectedAgentEndpointId?: string | null;
  selectedTask: DesktopTaskDetail | null;
  style?: CSSProperties;
  t: ReturnType<typeof createTranslator>;
};

function taskPreflightExecutorValue(
  selectedTask: DesktopTaskDetail | null,
  taskBlocks: DesktopBlockPreview[]
): string | null {
  if (!selectedTask) {
    return null;
  }
  const blockExecutors = new Set(
    taskBlocks
      .map((block) => block.executor)
      .filter((executor): executor is string => executor !== null)
  );
  if (blockExecutors.size === 1) {
    return [...blockExecutors][0] ?? null;
  }
  if (blockExecutors.size > 1) {
    return null;
  }
  return selectedTask.executor;
}

export function TaskInspector({
  agentEndpointCatalogErrorCode = null,
  agentEndpoints = [],
  canvasRef,
  className,
  error,
  graph,
  onAgentEndpointChange,
  onClose,
  onRefreshAgentEndpoints,
  refreshingAgentEndpoints = false,
  saveSelectedTaskPrompt,
  titleDraft,
  titleSaveError,
  changeSelectedTaskTitle,
  saveSelectedTaskTitle,
  retrySelectedTaskTitle,
  selectedAgentEndpointId = null,
  selectedTask,
  style,
  t
}: TaskInspectorProps) {
  const titleErrorId = useId();
  const titleNotSaved = titleSaveError !== undefined;
  const retryButton = useRef<HTMLButtonElement>(null);
  const taskBlocks: DesktopBlockPreview[] = useMemo(() => {
    if (!graph || !selectedTask) {
      return [];
    }
    return graph.tasks.find((task) => task.taskId === selectedTask.taskId)?.blocks ?? [];
  }, [graph, selectedTask]);
  const concreteExecutor = taskPreflightExecutorValue(selectedTask, taskBlocks);
  const endpointSelectValue =
    selectedAgentEndpointId ?? `local:${concreteExecutor ?? selectedTask?.executor ?? "manual"}`;
  const preflight = useExecutorPreflight({
    bridgeUnavailableMessage: t("bridgeUnavailable"),
    cacheKey: graph ? `${graph.graphVersion}:${graph.packageFingerprint}` : null,
    canvasRef: canvasRef ?? null,
    executorName: concreteExecutor
  });

  if (!selectedTask && !error) {
    return null;
  }

  return (
    <Card
      className={cn(
        "flex min-h-[420px] min-w-[380px] flex-col overflow-hidden bg-background shadow-xl",
        className
      )}
      size="sm"
      style={style}
    >
      <CardHeader className="border-b px-5 py-4">
        <CardTitle className="min-w-0">
          {selectedTask ? (
            <>
              <Input
                aria-label={t("title")}
                aria-invalid={titleNotSaved || undefined}
                aria-describedby={titleNotSaved ? titleErrorId : undefined}
                className="h-8 min-w-0 border-transparent bg-transparent px-0 text-lg font-semibold shadow-none focus-visible:border-transparent focus-visible:ring-0"
                value={titleDraft}
                onBlur={(event) => {
                  if (retryButton.current && event.relatedTarget === retryButton.current) return;
                  void saveSelectedTaskTitle();
                }}
                onChange={(event) => changeSelectedTaskTitle(event.target.value, titleDraft)}
              />
              {titleNotSaved ? (
                <div className="flex items-center gap-2">
                  <span
                    className="text-xs font-normal text-destructive"
                    id={titleErrorId}
                    role="alert"
                    title={titleSaveError}
                  >
                    {t("taskTitleNotSaved")}
                  </span>
                  <Button
                    ref={retryButton}
                    size="sm"
                    variant="outline"
                    onClick={() => void retrySelectedTaskTitle()}
                  >
                    {t("save")}
                  </Button>
                </div>
              ) : null}
            </>
          ) : (
            t("selectedTask")
          )}
        </CardTitle>
        {selectedTask ? (
          <CardDescription className="font-mono text-xs">{selectedTask.taskId}</CardDescription>
        ) : null}
        <CardAction className="flex items-center gap-1">
          {selectedTask ? (
            <Badge variant={statusVariant[selectedTask.status]}>{selectedTask.status}</Badge>
          ) : null}
          <Button size="icon-sm" variant="ghost" aria-label={t("close")} onClick={onClose}>
            <XIcon data-icon="inline-start" />
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex min-h-0 flex-1 flex-col gap-5 overflow-auto px-5 py-4">
        {selectedTask ? (
          <div className="flex min-h-0 flex-1 flex-col gap-5">
            <div className="flex flex-col gap-1" data-testid="task-agent-endpoint-selector">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-medium text-muted-foreground">
                  {t("agentEndpointLabel")}
                </div>
                {onRefreshAgentEndpoints ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={refreshingAgentEndpoints}
                    onClick={() => void onRefreshAgentEndpoints()}
                  >
                    {t("agentEndpointRefresh")}
                  </Button>
                ) : null}
              </div>
              <AgentEndpointSelect
                ariaLabel={t("agentEndpointLabel")}
                catalogHint={formatAgentEndpointFleetCatalogError(agentEndpointCatalogErrorCode, t)}
                disabled={!onAgentEndpointChange}
                endpoints={agentEndpoints}
                onValueChange={(value) => onAgentEndpointChange?.(value)}
                selectedEndpointId={endpointSelectValue}
                selectedUnknownLabel={
                  isUnassignedAgentEndpointSelectionId(endpointSelectValue)
                    ? t("agentEndpointSelectionRequired")
                    : undefined
                }
                unavailableLabel={t("unavailable")}
                unavailableReasonLabel={(reason) => formatAgentEndpointUnavailableReason(reason, t)}
              />
              <div className="flex min-h-7 items-center gap-2 text-xs text-muted-foreground">
                {!concreteExecutor ? (
                  <span>{t("executorPreflightSelectConcrete")}</span>
                ) : preflight.result ? (
                  <Badge
                    data-testid="task-executor-preflight-status"
                    variant={preflight.result.ok ? "secondary" : "destructive"}
                  >
                    {preflight.result.ok ? t("preflightPassed") : t("preflightFailed")}
                  </Badge>
                ) : preflight.error ? (
                  <span className="min-w-0 truncate text-destructive">{preflight.error}</span>
                ) : (
                  <span>{t("executorPreflightNotRun")}</span>
                )}
                <Button
                  data-testid="task-executor-preflight"
                  disabled={!canvasRef || !concreteExecutor || preflight.loading}
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("runPreflight")}
                  title={t("runPreflight")}
                  onClick={() => void preflight.runPreflight()}
                >
                  <RefreshCwIcon
                    className={preflight.loading ? "animate-spin" : undefined}
                    data-icon="inline-start"
                  />
                </Button>
              </div>
            </div>
            <AssigneeInspectorField
              localProjectId={graph?.projectId ?? null}
              workItem={
                selectedTask
                  ? {
                      kind: "task",
                      canvasId: canvasRef?.canvasId ?? "default",
                      taskId: selectedTask.taskId
                    }
                  : null
              }
              t={t}
            />
            <section className="border-t border-border/80 pt-4 text-xs">
              <div className="text-sm font-semibold">{t("taskExecutionSummary")}</div>
              {selectedTask.acceptance.length > 0 ? (
                <div className="mt-3 flex flex-col gap-2">
                  <div className="font-medium">{t("acceptanceCriteria")}</div>
                  {selectedTask.acceptance.map((item) => (
                    <div
                      className="border-b border-border/60 pb-2 text-muted-foreground"
                      key={item}
                    >
                      {item}
                    </div>
                  ))}
                </div>
              ) : null}
              {taskBlocks.length > 0 ? (
                <div className="mt-3 flex flex-col gap-1">
                  <div className="font-medium">{t("blockStack")}</div>
                  {taskBlocks.map((block) => (
                    <div
                      className="flex items-center justify-between gap-2 border-b border-border/60 py-2"
                      key={block.ref}
                    >
                      <span className="min-w-0 truncate">{block.title}</span>
                      <Badge variant={statusVariant[block.status]}>{block.status}</Badge>
                    </div>
                  ))}
                </div>
              ) : null}
            </section>
            <section className="flex flex-col gap-2 border-t border-border/80 pt-4">
              <div className="text-sm font-semibold">{t("taskPrompt")}</div>
              <TaskInspectorPrompt
                key={selectedTask.taskId}
                task={selectedTask}
                save={saveSelectedTaskPrompt}
                label={t("taskPrompt")}
              />
            </section>
            <WorkItemCollaborationPanel
              localProjectId={graph?.projectId ?? null}
              workItem={{
                kind: "task",
                canvasId: canvasRef?.canvasId ?? "default",
                taskId: selectedTask.taskId
              }}
              t={t}
            />
          </div>
        ) : (
          <div className="text-sm text-muted-foreground">{t("tasks")}</div>
        )}
      </CardContent>
      {error ? (
        <>
          <Separator />
          <CardContent>
            <Badge variant="destructive">{error}</Badge>
          </CardContent>
        </>
      ) : null}
    </Card>
  );
}
