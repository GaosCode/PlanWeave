import type { BoundTaskWorkspaceBridge } from "../../bridge";

import { HistoryIcon } from "lucide-react";
import type { TaskWorkspaceRunAction } from "./useTaskWorkspaceRunAction";
import { Button } from "@/components/ui/button";
import type { TaskWorkspaceSelectedRun } from "../contracts";

type RecoverAcpRunApi = Partial<Pick<BoundTaskWorkspaceBridge, "recoverTaskWorkspaceAcpRun">>;

export function TaskWorkspaceRecoverAcpRunAction({
  api,
  buttonLabel,
  request,
  selectedRun
}: {
  api: RecoverAcpRunApi | null;
  buttonLabel: string;
  request: TaskWorkspaceRunAction;
  selectedRun: TaskWorkspaceSelectedRun;
}) {
  const { available, identity } = selectedRun.item.run.capabilities.recoverAcpSession;
  if (!available || !identity) return null;
  const execute = api?.recoverTaskWorkspaceAcpRun;
  return (
    <Button
      aria-label={buttonLabel}
      disabled={!execute || request.pending === "recoverAcpSession"}
      onClick={() => {
        if (execute)
          void request.start("recoverAcpSession", () =>
            execute(identity, {
              source: "planweave-desktop",
              reason: "User requested recovery of an interrupted ACP session."
            })
          );
      }}
      size="sm"
      type="button"
      variant="outline"
    >
      <HistoryIcon />
      {buttonLabel}
    </Button>
  );
}
