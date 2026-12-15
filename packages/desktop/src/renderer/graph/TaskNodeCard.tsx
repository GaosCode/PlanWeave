import { Handle, Position, type NodeProps } from "@xyflow/react";
import { type CSSProperties, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import {
  ClipboardIcon,
  FolderOpenIcon,
  MessageSquareIcon,
  MessageSquareWarningIcon,
  PlayIcon,
  ScanSearchIcon,
  Trash2Icon
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from "@/components/ui/card";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger
} from "@/components/ui/context-menu";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger
} from "@/components/ui/popover";
import { registerDragSurface } from "../hooks/graphLayoutDrag";
import { commentActionLabel } from "../collaboration/commentViewModels";
import { AgentEndpointSelect } from "../collaboration/AgentEndpointSelect";
import { isUnassignedAgentEndpointSelectionId } from "../collaboration/agentEndpointPreferences";
import { PromptSaveConflict } from "../components/PromptSaveConflict";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { TaskFlowNode } from "../types";
import { BlockPreviewButton } from "./BlockPreviewButton";
import { CompactAssigneeChipView } from "../team/CompactAssigneeChip";
import { WorkItemCommentPopover } from "../team/WorkItemCommentPopover";
import { SharedResourceBadges } from "./sharedResourceBadges";
import { sharedResourceColor } from "./sharedResourceColors";
import { taskNodeStatusVisual, TaskNodeStatusMarker } from "./taskNodeStatus";

export const taskNodeSelectedClassName = "outline-2 outline-offset-2 outline-state-selected";

const taskDependencyHandleClassName = "size-3 border-2 border-surface-base bg-text-strong";
const taskDependencySourceHandleTopPercent = 44;
const taskDependencyTargetHandleTopPercent = 56;

function taskDependencyHandleStyle(topPercent: number): CSSProperties {
  return { top: `${topPercent}%` };
}

export function TaskNodeCard({ data, selected }: NodeProps<TaskFlowNode>) {
  const {
    task,
    titleDraft,
    titleSaveError,
    promptDraft,
    promptConflict,
    saveState,
    agentEndpoints,
    agentEndpointFleetCatalogError = null,
    selectedAgentEndpointId,
    labels,
    selectedBlock,
    sharedResources = [],
    activeSharedResources = new Set(),
    highlightedResource = null,
    resourceHighlighted = false,
    dimmed = false,
    transitionEpochByResource = {},
    assigneeChip = null,
    blockAssigneeChips = {},
    commentUi = null,
    runtimeOperationsAllowed,
    runtimeStatusKnown,
    onTitleChange,
    onTitleSave,
    onTitleRetry,
    onAgentEndpointChange,
    onPromptChange,
    onPromptHistoryRedo,
    onPromptHistoryUndo,
    onPromptSave,
    onBlockSelect,
    onBlockWorkspaceOpen,
    onTaskOpen,
    onAgentPromptCopy,
    onRevealTaskInFinder,
    onAutoRunScopeStart,
    onTaskDelete,
    onBlockDelete,
    onResourceHover = () => undefined,
    onResourcePin = () => undefined
  } = data;
  const [promptText, setPromptText] = useState(promptDraft);
  const composingPrompt = useRef(false);
  const compositionStartText = useRef(promptDraft);
  useEffect(
    () => () => {
      if (composingPrompt.current) {
        composingPrompt.current = false;
        onPromptChange(task.taskId, compositionStartText.current);
      }
    },
    [onPromptChange, task.taskId]
  );
  useEffect(() => {
    if (!composingPrompt.current) setPromptText(promptDraft);
  }, [promptDraft]);
  const [taskCommentsOpen, setTaskCommentsOpen] = useState(false);
  const hasException = task.exceptions.length > 0;
  const stopped =
    !hasException &&
    !task.blocks.some((block) => block.status === "in_progress") &&
    task.blocks.some((block) => block.stopped || block.remoteExecution?.status === "stopped");
  const displayStatus = stopped ? "stopped" : task.status;
  const statusVisual = taskNodeStatusVisual(
    runtimeStatusKnown ? displayStatus : "unknown",
    runtimeStatusKnown && hasException
  );
  const highlightColor =
    resourceHighlighted && highlightedResource
      ? sharedResourceColor(highlightedResource).dot
      : null;
  const statusLabel = runtimeStatusKnown
    ? hasException
      ? labels.exception
      : stopped
        ? labels.stopped
        : task.status
    : labels.runtimeStatusUnavailable;
  const handlePromptKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composingPrompt.current || event.nativeEvent.isComposing) return;
    const key = event.key.toLowerCase();
    const isUndo = (event.metaKey || event.ctrlKey) && !event.shiftKey && key === "z";
    const isRedo =
      ((event.metaKey || event.ctrlKey) && event.shiftKey && key === "z") ||
      (event.ctrlKey && !event.metaKey && key === "y");
    if (!isUndo && !isRedo) {
      return;
    }
    if (promptText !== task.promptMarkdown) {
      return;
    }
    event.preventDefault();
    void (isUndo ? onPromptHistoryUndo() : onPromptHistoryRedo());
  };

  const titleErrorId = useId();
  const retryTitleButton = useRef<HTMLButtonElement>(null);
  const titleNotSaved = titleSaveError !== undefined;

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <Card
          ref={registerDragSurface}
          className={cn(
            "h-auto min-h-[220px] w-[320px] border transition-[border-color,box-shadow,opacity] duration-[var(--motion-duration-fast)] ease-[var(--motion-ease-standard)]",
            statusVisual.cardClassName,
            selected ? taskNodeSelectedClassName : null,
            resourceHighlighted ? "ring-2" : null,
            dimmed ? "opacity-40" : null
          )}
          data-resource-highlighted={resourceHighlighted ? "true" : "false"}
          data-dimmed={dimmed ? "true" : "false"}
          data-task-id={task.taskId}
          data-testid="task-node-card"
          size="sm"
          style={
            highlightColor
              ? ({
                  ["--shared-resource-highlight-color" as string]: highlightColor,
                  boxShadow: `0 0 0 2px ${highlightColor}`
                } as CSSProperties)
              : undefined
          }
        >
          <Handle
            className={taskDependencyHandleClassName}
            data-graph-interaction="dependency-handle"
            onClick={(event) => event.stopPropagation()}
            type="target"
            position={Position.Left}
            style={taskDependencyHandleStyle(taskDependencyTargetHandleTopPercent)}
          />
          <CardHeader className="min-h-12">
            <CardTitle className="min-w-0">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <Input
                  aria-label={`${task.taskId} title`}
                  aria-invalid={titleNotSaved || undefined}
                  aria-describedby={titleNotSaved ? titleErrorId : undefined}
                  className="h-8 min-w-0 flex-1 border-transparent bg-transparent px-1 font-semibold text-text-strong shadow-none placeholder:text-text-faint focus-visible:border-state-selected/40 focus-visible:bg-surface-base"
                  value={titleDraft}
                  onChange={(event) => onTitleChange(task.taskId, event.target.value, titleDraft)}
                  onBlur={(event) => {
                    if (
                      retryTitleButton.current &&
                      event.relatedTarget === retryTitleButton.current
                    )
                      return;
                    onTitleSave(task.taskId);
                  }}
                />
                <TaskNodeStatusMarker
                  hasException={runtimeStatusKnown && hasException}
                  label={statusLabel}
                  status={runtimeStatusKnown ? displayStatus : "unknown"}
                />
              </div>
              {titleNotSaved ? (
                <div className="flex items-center gap-2">
                  <span
                    className="px-1 text-xs font-normal text-destructive"
                    id={titleErrorId}
                    role="alert"
                    title={titleSaveError}
                  >
                    {labels.titleNotSaved}
                  </span>
                  {onTitleRetry ? (
                    <Button
                      ref={retryTitleButton}
                      size="sm"
                      variant="outline"
                      onClick={() => onTitleRetry(task.taskId)}
                    >
                      {labels.saveTitle}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </CardTitle>
            <CardDescription className="flex flex-wrap items-center gap-2">
              <div className="flex min-w-0 flex-col gap-1">
                <AgentEndpointSelect
                  ariaLabel={labels.agent}
                  catalogHint={agentEndpointFleetCatalogError}
                  endpoints={agentEndpoints}
                  onValueChange={(value) => onAgentEndpointChange(task.taskId, value)}
                  selectedEndpointId={selectedAgentEndpointId}
                  selectedUnknownLabel={
                    isUnassignedAgentEndpointSelectionId(selectedAgentEndpointId)
                      ? labels.agentEndpointSelectionRequired
                      : selectedAgentEndpointId === "__custom"
                        ? labels.customExecutor
                        : labels.agentEndpointSelectionUnavailable
                  }
                  triggerClassName="h-7 w-32 border-border/80 bg-surface-base text-xs text-text shadow-none"
                  unavailableLabel={labels.unavailable}
                  unavailableReasonLabel={labels.agentEndpointUnavailableReason}
                />
              </div>
              {assigneeChip ? (
                <CompactAssigneeChipView chip={assigneeChip} label={labels.assignee} size="sm" />
              ) : null}
            </CardDescription>
            <CardAction className="flex items-center gap-1">
              {commentUi ? (
                <WorkItemCommentPopover
                  workItem={{
                    kind: "task",
                    canvasId: commentUi.canvasId,
                    taskId: task.taskId
                  }}
                  commentCount={commentUi.taskCommentCount}
                  open={taskCommentsOpen}
                  onOpenChange={setTaskCommentsOpen}
                  t={commentUi.t}
                />
              ) : null}
              {hasException ? (
                <Popover>
                  <PopoverTrigger asChild>
                    <Button size="icon-sm" variant="destructive" aria-label={labels.taskException}>
                      <MessageSquareWarningIcon data-icon="inline-start" />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-80">
                    <PopoverHeader>
                      <PopoverTitle>{labels.exceptionOverlay}</PopoverTitle>
                      <PopoverDescription>{task.taskId}</PopoverDescription>
                    </PopoverHeader>
                    <div className="flex flex-col gap-2">
                      {task.exceptions.map((exception) => {
                        const reason = labels.exceptionReason(exception.reason);
                        return (
                          <div
                            className="rounded-md border border-state-failed/35 bg-state-failed-surface p-2"
                            key={`${exception.ref}-${exception.source}`}
                          >
                            <div className="text-sm font-medium text-text-strong">
                              {exception.ref}
                            </div>
                            <div className="text-xs text-text-muted">{reason.message}</div>
                            {reason.diagnostics ? (
                              <details className="mt-2 text-xs text-text-muted">
                                <summary className="cursor-pointer">{labels.diagnostics}</summary>
                                <p className="mt-1 break-words font-mono">{reason.diagnostics}</p>
                              </details>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </PopoverContent>
                </Popover>
              ) : null}
            </CardAction>
          </CardHeader>
          {sharedResources.length > 0 ? (
            <SharedResourceBadges
              resources={sharedResources}
              activeResources={activeSharedResources}
              highlightedResource={highlightedResource}
              transitionEpochByResource={transitionEpochByResource}
              labels={{
                sharedResource: labels.sharedResource,
                sharedResourceActive: labels.sharedResourceActive,
                moreResources: labels.moreResources
              }}
              onResourceHover={onResourceHover}
              onResourcePin={onResourcePin}
            />
          ) : null}
          <CardContent className="flex min-h-0 flex-1 flex-col gap-2.5">
            <div className="flex flex-col gap-1">
              <div className="text-xs font-medium text-text-muted">{labels.taskPrompt}</div>
              <Textarea
                aria-label={`${task.taskId} prompt`}
                className="nodrag nowheel h-16 resize-none overflow-y-auto overscroll-contain border-border/80 bg-surface-base text-xs text-text shadow-none placeholder:text-text-faint focus-visible:border-state-selected/40"
                value={promptText}
                onChange={(event) => {
                  setPromptText(event.target.value);
                  if (composingPrompt.current) {
                    onPromptChange(task.taskId, event.target.value, { isComposing: true });
                  } else {
                    onPromptChange(task.taskId, event.target.value);
                  }
                }}
                onCompositionStart={() => {
                  compositionStartText.current = promptText;
                  composingPrompt.current = true;
                  onPromptChange(task.taskId, promptText, { isComposing: true });
                }}
                onCompositionEnd={(event) => {
                  composingPrompt.current = false;
                  setPromptText(event.currentTarget.value);
                  onPromptChange(task.taskId, event.currentTarget.value);
                }}
                onBlur={(event) => {
                  if (composingPrompt.current) {
                    composingPrompt.current = false;
                    onPromptChange(task.taskId, event.currentTarget.value);
                  }
                  void onPromptSave(task.taskId);
                }}
                onKeyDown={handlePromptKeyDown}
              />
              {saveState === "error" ? (
                <PromptSaveConflict
                  remote={promptConflict?.remote}
                  notSaved={labels.promptNotSaved}
                  currentPrompt={labels.currentSavedPrompt}
                  savePrompt={labels.savePrompt}
                  onConfirm={() => onPromptSave(task.taskId, promptConflict)}
                />
              ) : (
                <div className="text-xs text-text-faint">{saveState}</div>
              )}
            </div>
            <div className="flex min-h-0 flex-col gap-1">
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-text-muted">
                <span>{labels.blockStack}</span>
              </div>
              <div className="flex flex-col gap-1">
                {task.blocks.map((block) => (
                  <BlockPreviewButton
                    assigneeChip={blockAssigneeChips[block.ref] ?? null}
                    block={block}
                    key={block.ref}
                    labels={labels}
                    onDelete={onBlockDelete}
                    onInspect={onBlockSelect}
                    onRun={(ref) => void onAutoRunScopeStart({ kind: "block", blockRef: ref })}
                    runtimeOperationsAllowed={runtimeOperationsAllowed}
                    runtimeStatusKnown={runtimeStatusKnown}
                    onSelect={onBlockWorkspaceOpen}
                    selectedBlockRef={selectedBlock?.ref ?? null}
                    commentUi={
                      commentUi
                        ? {
                            canvasId: commentUi.canvasId,
                            commentCount: commentUi.blockCommentCounts[block.ref] ?? null,
                            t: commentUi.t
                          }
                        : null
                    }
                  />
                ))}
              </div>
            </div>
          </CardContent>
          <Handle
            className={taskDependencyHandleClassName}
            data-graph-interaction="dependency-handle"
            onClick={(event) => event.stopPropagation()}
            type="source"
            position={Position.Right}
            style={taskDependencyHandleStyle(taskDependencySourceHandleTopPercent)}
          />
        </Card>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => onTaskOpen(task.taskId)}>
          <ScanSearchIcon data-icon="inline-start" />
          {labels.inspectTask}
        </ContextMenuItem>
        {commentUi ? (
          <ContextMenuItem onSelect={() => setTaskCommentsOpen(true)}>
            <MessageSquareIcon data-icon="inline-start" />
            {commentActionLabel(commentUi.taskCommentCount, commentUi.t)}
          </ContextMenuItem>
        ) : null}
        <ContextMenuItem onSelect={() => onAgentPromptCopy(task.taskId)}>
          <ClipboardIcon data-icon="inline-start" />
          {labels.copyAgentPrompt}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => onRevealTaskInFinder(task.taskId)}>
          <FolderOpenIcon data-icon="inline-start" />
          {labels.openTaskInFileManager}
        </ContextMenuItem>
        <ContextMenuItem
          disabled={!runtimeOperationsAllowed}
          onSelect={() => void onAutoRunScopeStart({ kind: "task", taskId: task.taskId })}
        >
          <PlayIcon data-icon="inline-start" />
          {labels.runTask}
        </ContextMenuItem>
        <ContextMenuItem variant="destructive" onSelect={() => onTaskDelete(task.taskId)}>
          <Trash2Icon data-icon="inline-start" />
          {labels.deleteTask}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
