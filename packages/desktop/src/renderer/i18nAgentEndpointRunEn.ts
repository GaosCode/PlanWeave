export const agentEndpointRunEnCatalog = {
  ownerRecoveryPending:
    "The remote result for {block} is still unconfirmed. PlanWeave will check again without starting another run. [{code}]",
  workspaceExecutionConflictError:
    "The requested run conflicts with the current execution state. Refresh the canvas and check the existing run before retrying. [{code}]",
  workspaceExecutionRequestFailedError:
    "The run could not be started. Check the Workspace connection and run details, then retry. [{code}]",
  claimBusBlockedError:
    "Claim bus stopped before the next unit ({reason}). Resolve the block condition, then run again. [{code}]",
  claimBusIdleError:
    "No claimable work remains, but this scope is not complete ({reason}). Wait for status sync or fix remaining blocks, then re-run. [{code}]",
  claimBusCancelledError: "Claim-bus run was cancelled. Start again when ready. [{code}]",
  claimBusRouteMissingError:
    "No local/remote route for block {block}. Re-select an Agent Endpoint for that block, then run again. [{code}]",
  localAgentUnitFailedError:
    "Local agent unit for {block} ended as {phase}. Inspect the Auto Run failure for that block, fix it, then re-run. [{code}]",
  localAgentRunNotStartedError:
    "Local Auto Run did not start for {block}. Check the Desktop Auto Run control, then try again. [{code}]",
  agentEndpointPreferenceMismatchError:
    "Endpoint binding for {block} no longer matches the package executor ({detail}). Re-select the Agent Endpoint in Desktop. [{code}]",
  agentEndpointSelectionMissingError:
    "No endpoint selection for {block}. Choose an Agent Endpoint, then run again. [{code}]",
  agentEndpointUnavailableError:
    "Endpoint “{endpoint}” is unavailable for {block} ({reason}). Fix availability or re-select the endpoint, then run again. [{code}]",
  agentEndpointUnknownError:
    "Saved remote endpoint for {block} is no longer listed ({endpoint}). It may have been revoked or is not authorized for this canvas. Re-select an Agent Endpoint. [{code}]",
  remoteAgentBlockFailedError:
    "Remote run for {block} ended as {state}. Check Host/operation details, then retry. [{code}]",
  remoteAgentFailureError:
    "{message} Fix the Host/remote failure for this block, then retry. [{code}]",
  collaborationRuntimeStatusUnavailableError:
    "Workspace execution is unavailable. Reconnect the Workspace Canvas, then re-run. [{code}]",
  collaborationRuntimePreparingEnvironmentError: "Preparing the execution environment. [{code}]",
  collaborationRuntimeTaskStatusUnavailableError:
    "Collaboration status for task {task} is missing. Refresh the canvas or reconnect, then re-run. [{code}]",
  collaborationRuntimeBlockStatusUnavailableError:
    "Collaboration status for block {block} is missing. Refresh the canvas or reconnect, then re-run. [{code}]",
  agentEndpointFleetCredentialMissing:
    "Remote Agent Hosts need a server-admin credential. Open Settings → Server and import an operator token. [{code}]",
  agentEndpointFleetProfileNotActive:
    "Select a server-admin profile in Settings → Server to list remote Agent Hosts. [{code}]",
  agentEndpointFleetBridgeUnavailable:
    "Desktop cannot reach server-admin controls. Restart Desktop and try again. [{code}]",
  agentEndpointFleetLocalServerNotReady:
    "Remote executors are unavailable while the local Server is still starting. Wait a moment and retry.",
  agentEndpointFleetLoadFailed:
    "Remote executors are currently unavailable. Check the Server connection in Settings → Server.",
  agentEndpointHumanPrincipalUnavailable:
    "Remote Agents need a signed-in person identity. Connect the Workspace, then retry."
} as const;
