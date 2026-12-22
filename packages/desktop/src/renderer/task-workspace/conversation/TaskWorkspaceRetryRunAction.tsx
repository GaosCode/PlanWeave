import type { BoundTaskWorkspaceBridge } from "../../bridge";

import { RotateCcwIcon } from "lucide-react";
import type { TaskWorkspaceRunAction } from "./useTaskWorkspaceRunAction";
import { Button } from "@/components/ui/button";
import type { TaskWorkspaceSelectedRun } from "../contracts";

type RetryRunApi = Partial<Pick<BoundTaskWorkspaceBridge, "retryTaskWorkspaceRun">>;

export function TaskWorkspaceRetryRunAction({
  api,
  buttonLabel,
  request,
  selectedRun
}: {
  api: RetryRunApi | null;
  buttonLabel: string;
  request: TaskWorkspaceRunAction;
  selectedRun: TaskWorkspaceSelectedRun;
}) {
  const { available, identity } = selectedRun.item.run.capabilities.retry;
  if (!available || !identity) return null;
  const execute = api?.retryTaskWorkspaceRun;
  return (
    <Button
      aria-label={buttonLabel}
      disabled={!execute || request.pending === "retry"}
      onClick={() => {
        if (execute) void request.start("retry", () => execute(identity));
      }}
      size="sm"
      type="button"
      variant="outline"
    >
      <RotateCcwIcon />
      {buttonLabel}
    </Button>
  );
}
