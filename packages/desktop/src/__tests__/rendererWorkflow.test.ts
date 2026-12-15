import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const sourceDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("desktop renderer workflow guardrails", () => {
  it("keeps the Electron smoke on real renderer interactions without test-only IPC or text selectors", async () => {
    const [mainSource, smokeSource, smokeDriverSource, todoSource] = await Promise.all([
      readFile(resolve(sourceDir, "main", "main.ts"), "utf8"),
      readFile(resolve(sourceDir, "main", "smoke.ts"), "utf8"),
      readFile(resolve(sourceDir, "..", "scripts", "electron-smoke.ts"), "utf8"),
      readFile(resolve(sourceDir, "renderer", "views", "TodoView.tsx"), "utf8")
    ]);

    expect(smokeSource).toContain("async function runRendererManualSmoke");
    expect(smokeSource).toContain("await reloadSmokeRenderer(window)");
    expect(smokeSource).toContain('data-project-loading="false"');
    expect(smokeSource).toContain("const clickByTestId = async");
    expect(smokeSource).toContain('await clickByTestId("sidebar-statistics")');
    expect(smokeSource).toContain('await clickByTestId("sidebar-search")');
    expect(smokeSource).toContain('await clickByTestId("sidebar-settings")');
    expect(smokeSource).toContain(
      'await waitForSelector("[data-auto-run-control]", "Floating Auto Run control")'
    );
    expect(smokeSource).toContain('await openContextMenuByTestId("auto-run-trigger")');
    expect(smokeSource).toContain('await clickByTestId("auto-run-open-panel")');
    expect(smokeSource).toContain(
      'await waitForSelector(\'[data-testid="auto-run-mini-panel"]\', "mini Auto Run panel")'
    );
    expect(smokeSource).toContain('await clickByTestId("auto-run-open-record")');
    expect(smokeSource).toContain('recordActionPath.endsWith("metadata.json")');
    expect(smokeSource).toContain("recordRunId !== statusRunId");
    expect(smokeSource).toContain("!statusRunId || !recordRunId");
    expect(smokeSource).toContain("window.planweaveSmoke.clearLastRevealPath()");
    expect(smokeSource).toContain("await waitForSmokeRevealPath(recordActionPath)");
    expect(smokeSource).toContain('const fixtureTaskId = "T-001"');
    expect(smokeSource).toContain('const fixtureBlockRef = "T-001#B-001"');
    expect(smokeSource).toContain('[data-testid="task-node-block"][data-block-ref="');
    expect(smokeSource.match(/await waitForFixtureBlock\(\)/g)).toHaveLength(2);
    expect(smokeSource).toContain('data-workspace-status="ready"');
    expect(smokeSource).toContain('[data-testid="task-workspace-title-block"]');
    expect(smokeSource).toContain('[data-testid="task-workspace-run-summary"]');
    expect(smokeSource).toContain('data-record-ready="true"');
    expect(smokeSource).toContain('await clickByTestId("task-workspace-back")');
    expect(smokeSource).toContain(
      'await waitForSelector(\'[data-testid="todo-view"]\', "Todo view")'
    );
    expect(smokeSource).toContain("taskWorkspaceDiagnostics");
    expect(smokeSource).not.toContain("getTaskWorkspace(");
    expect(smokeSource).not.toContain("getTaskWorkspaceRunDetail(");
    expect(smokeSource).not.toContain('await clickByText("新建任务画布")');
    expect(smokeSource).not.toContain('await clickByText("生成 Draft")');
    expect(smokeSource).not.toContain('await clickByText("确认写入")');
    expect(smokeSource).not.toContain('await clickByText("统计")');
    expect(smokeSource).not.toContain('await clickByText("搜索")');
    expect(smokeSource).not.toContain('await clickByText("设置")');
    expect(smokeSource).not.toContain('await waitForText("运行面板")');
    expect(smokeSource).not.toContain('await waitForText("当前 Block")');
    expect(smokeSource).not.toContain('await waitForText("ready")');
    expect(smokeSource).not.toContain("planweave:rendererSmoke");
    expect(todoSource).toContain('data-testid="todo-view"');
    expect(smokeDriverSource).toContain("assertSmokeProcess");
    expect(mainSource).toContain("app.isPackaged && !isDev && !isSmokeRun");
    expect(mainSource).toContain("delete process.env.PLANWEAVE_HOME");
    const policy = await readFile(resolve(sourceDir, "main", "backgroundTest.ts"), "utf8");
    expect(policy).toContain('app.setPath("userData", profile)');
    expect(policy).toContain('app.setPath("sessionData", profile)');
    expect(mainSource.startsWith('import { background } from "./backgroundTestStartup.js";')).toBe(
      true
    );
    const startup = await readFile(resolve(sourceDir, "main", "backgroundTestStartup.ts"), "utf8");
    expect(startup).toContain("configureBackgroundTest();");
    for (const name of [
      "smoke.ts",
      "__tests__/smoke/smokeCollaboration.ts",
      "__tests__/smoke/smokeCollaborationAccessibility.ts",
      "__tests__/smoke/smokeRemoteAgentCatalog.ts"
    ]) {
      const driver = await readFile(resolve(sourceDir, "main", name), "utf8");
      expect(driver).not.toMatch(/steal:|\.show\(|webContents\.focus\(|sendInputEvent/);
    }
    expect(mainSource).toContain("app.requestSingleInstanceLock()");
  });

  it("keeps Task Workspace smoke selectors on stable data attributes rather than locale text", async () => {
    const [shellSource, headerSource, timelineSource, blockButtonSource, cardSource] =
      await Promise.all([
        readFile(
          resolve(sourceDir, "renderer", "task-workspace", "TaskWorkspaceShell.tsx"),
          "utf8"
        ),
        readFile(
          resolve(sourceDir, "renderer", "task-workspace", "TaskWorkspaceHeader.tsx"),
          "utf8"
        ),
        readFile(
          resolve(sourceDir, "renderer", "task-workspace", "timeline", "TaskWorkspaceTimeline.tsx"),
          "utf8"
        ),
        readFile(resolve(sourceDir, "renderer", "graph", "BlockPreviewButton.tsx"), "utf8"),
        readFile(resolve(sourceDir, "renderer", "graph", "TaskNodeCard.tsx"), "utf8")
      ]);

    expect(shellSource).toContain('data-workspace-status="ready"');
    expect(shellSource).toContain("data-workspace-status={status}");
    expect(shellSource).toContain("data-task-id={workspace.task.taskId}");
    expect(headerSource).toContain('data-testid="task-workspace-back"');
    expect(headerSource).toContain("data-task-id={workspace.task.taskId}");
    expect(headerSource).toContain("data-task-title={workspace.task.title}");
    expect(timelineSource).toContain('data-testid="task-workspace-run-summary"');
    expect(timelineSource).toContain("data-record-id={run.recordId}");
    expect(timelineSource).toContain("data-status={run.status}");
    expect(blockButtonSource).toContain('data-testid="task-node-block"');
    expect(blockButtonSource).toContain("data-block-ref={block.ref}");
    expect(cardSource).toContain("data-task-id={task.taskId}");
  });
});
