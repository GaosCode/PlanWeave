import type { agentEndpointRunEnCatalog } from "./i18nAgentEndpointRunEn";

export const agentEndpointRunZhCnCatalog = {
  ownerRecoveryPending: "尚未确认 {block} 的远端结果。PlanWeave 会继续查询，不会重复启动。[{code}]",
  workspaceExecutionConflictError:
    "运行状态发生冲突。请刷新画布，查看已有运行的状态后重试。[{code}]",
  workspaceExecutionRequestFailedError:
    "未能启动运行。请检查 Workspace 连接和运行详情后重试。[{code}]",
  claimBusBlockedError:
    "认领总线在下一单元前停止（{reason}）。请先解除阻塞条件，再重新运行。[{code}]",
  claimBusIdleError:
    "已无可用认领单元，但本范围尚未完成（{reason}）。请等待状态同步或处理剩余块后重跑。[{code}]",
  claimBusCancelledError: "认领总线运行已取消。准备好后请重新开始。[{code}]",
  claimBusRouteMissingError:
    "块 {block} 没有本地/远程路由。请为该块重新选择 Agent Endpoint，再运行。[{code}]",
  localAgentUnitFailedError:
    "块 {block} 的本地 agent 单元以 {phase} 结束。请检查该块的 Auto Run 失败原因，修复后重跑。[{code}]",
  localAgentRunNotStartedError:
    "块 {block} 的本地 Auto Run 未能启动。请检查 Desktop Auto Run 控件后重试。[{code}]",
  agentEndpointPreferenceMismatchError:
    "块 {block} 的 Endpoint 绑定与包内执行器不一致（{detail}）。请在 Desktop 中重新选择 Agent Endpoint。[{code}]",
  agentEndpointSelectionMissingError:
    "块 {block} 没有 Endpoint 选择。请先选择 Agent Endpoint，再运行。[{code}]",
  agentEndpointUnavailableError:
    "Endpoint「{endpoint}」对块 {block} 不可用（{reason}）。请恢复可用性或改选 Endpoint 后重跑。[{code}]",
  agentEndpointUnknownError:
    "块 {block} 保存的远程 Endpoint 已不在当前目录（{endpoint}）。可能已被撤销或未授权给此画布。请重新选择 Agent Endpoint。[{code}]",
  remoteAgentBlockFailedError:
    "块 {block} 的远程运行以 {state} 结束。请检查 Host/operation 详情后重试。[{code}]",
  remoteAgentFailureError: "{message} 请处理该块的 Host/远程失败后重试。[{code}]",
  collaborationRuntimeStatusUnavailableError:
    "Workspace 执行不可用。请重新连接 Workspace 画布后再重跑。[{code}]",
  collaborationRuntimePreparingEnvironmentError: "正在准备执行环境。[{code}]",
  collaborationRuntimeTaskStatusUnavailableError:
    "任务 {task} 的协作状态缺失。请刷新画布或重新连接后再重跑。[{code}]",
  collaborationRuntimeBlockStatusUnavailableError:
    "块 {block} 的协作状态缺失。请刷新画布或重新连接后再重跑。[{code}]",
  agentEndpointFleetCredentialMissing:
    "列出远程 Agent Host 需要 server-admin 凭证。请打开设置 → Server并导入 operator token。[{code}]",
  agentEndpointFleetProfileNotActive:
    "请在设置 → Server中选择 server-admin 配置文件以列出远程 Agent Host。[{code}]",
  agentEndpointFleetBridgeUnavailable:
    "Desktop 无法访问 server-admin 控制面。请重启 Desktop 后重试。[{code}]",
  agentEndpointFleetLocalServerNotReady: "本地 Server 仍在启动中，远程执行器暂不可用，请稍候再试。",
  agentEndpointFleetLoadFailed: "远程执行器暂不可用。请在设置 → Server中检查 Server 连接。",
  agentEndpointHumanPrincipalUnavailable:
    "远程 Agent 需要已登录的人员身份。请先连接 Workspace，再重试。"
} satisfies Record<keyof typeof agentEndpointRunEnCatalog, string>;
