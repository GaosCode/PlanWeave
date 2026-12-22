import { DEFAULT_ACP_SHUTDOWN_POLICY } from "@planweave-ai/runtime";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { expect } from "vitest";
import { RemoteAcpExecutor } from "../../../../agent-host/src/execution/remoteAcpExecutor.js";
import { openAgentHostRemoteExecutionOutbox } from "../../../../agent-host/src/state/remoteExecutionOutbox.js";
import type { setupWorkspaceExecutionStartServer } from "../workspaceExecutionStartServerFixture.js";

export async function runOwnerRemoteExecutor(
  h: Awaited<ReturnType<typeof setupWorkspaceExecutionStartServer>>,
  dispatchId: string
) {
  const commands = h.f.mailbox
    .listAfter(h.f.host.id, 0)
    .map((item) => item.command)
    .filter((c) => c.type === "execute_block" && c.dispatchId === dispatchId);
  expect(commands).toHaveLength(1);
  const input = commands[0];
  if (input.type !== "execute_block") throw Error("missing execution");
  const outbox = await openAgentHostRemoteExecutionOutbox(join(h.root, "executor.sqlite"));
  const path = fileURLToPath(
    new URL("../../../../runtime/src/__tests__/support/acpMockAgent.mjs", import.meta.url)
  );
  const events = async () =>
    (await readFile(join(h.root, "lifecycle.log"), "utf8")).trim().split("\n");
  try {
    const executor = new RemoteAcpExecutor({
      workspaceResolver: { resolve: () => ({ cwd: h.root }) },
      runtimeWorkspaceResolver: { resolve: () => ({ cwd: h.root }) },
      profileResolver: {
        resolve: () => ({
          agentId: input.envelope.agentId,
          capabilityPolicy: { required: [], optional: [] },
          launch: { command: process.execPath, args: [path, "success", "--control-dir", h.root] },
          env: {},
          shutdown: DEFAULT_ACP_SHUTDOWN_POLICY,
          session: {}
        })
      },
      hostCapabilities: input.envelope.requiredCapabilities,
      outbox
    });
    const reports: Buffer[] = [];
    const result = await executor.execute(input, {
      signal: new AbortController().signal,
      sessionStart: { kind: "new" },
      executionKey: [input.dispatchId, input.leaseId, input.executionAttemptId].join(":"),
      artifacts: {
        download: async () => {
          throw Error("unexpected download");
        },
        upload: async ({ bytes }) => {
          reports.push(Buffer.from(bytes));
          return `artifact:sha256:${createHash("sha256").update(bytes).digest("hex")}`;
        }
      }
    });
    expect(reports).toHaveLength(1);
    expect(result.reportArtifactRef).toBe(
      `artifact:sha256:${createHash("sha256").update(reports[0]).digest("hex")}`
    );
    return { report: reports[0], events };
  } finally {
    outbox.close();
  }
}
