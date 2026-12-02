import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  createSqlitePlanGraphStore,
  executePlanGraphCommand,
  loadPlanGraphPackage,
  type PlanGraphCommand
} from "../plangraph/index.js";
import { planGraphCommandSchema } from "../plangraph/commandSchema.js";
import { updateBlockFields, updateTaskFields } from "../desktop/graphApi.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import {
  canvasWithRedoBranch,
  originalEdges,
  runCanvasInFreshProcess
} from "./canvasDependencyHistoryTestHelpers.js";

const taskId = "T-001";
const implementation = "T-001#B-001";
const review = "T-001#R-001";
const markdown = "# New body\r\n  text\t\r\n";
const hook = {
  id: "quality",
  type: "executable",
  command: "git",
  args: ["status"],
  executionPolicy: "trusted-local"
} as const;
const task = (fields: Extract<PlanGraphCommand, { type: "updateTaskFields" }>["fields"]) =>
  ({ type: "updateTaskFields", taskId, fields }) as const;
const block = (
  blockRef: string,
  fields: Extract<PlanGraphCommand, { type: "updateBlockFields" }>["fields"]
) => ({ type: "updateBlockFields", blockRef, fields }) as const;
const conflict = {
  ok: false,
  diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
};

for (const { name, edit, readback, expectedTask, expectedImplementation, expectedReview } of [
  {
    name: "task executor",
    edit: task({ executor: " codex " }),
    readback: task({ executor: "codex" }),
    expectedTask: { executor: "codex" }
  },
  {
    name: "block executor",
    edit: block(implementation, { executor: " codex " }),
    readback: block(implementation, { executor: "codex" }),
    expectedImplementation: { executor: "codex" }
  },
  {
    name: "block executor and Prompt",
    edit: block(implementation, { executor: " codex ", promptMarkdown: markdown }),
    readback: block(implementation, { executor: "codex", promptMarkdown: markdown }),
    expectedImplementation: { executor: "codex" }
  },
  {
    name: "task executor and Prompt",
    edit: task({ executor: " codex ", promptMarkdown: markdown }),
    readback: task({ executor: "codex", promptMarkdown: markdown }),
    expectedTask: { executor: "codex" }
  },
  {
    name: "implementation planning and Prompt",
    edit: block(implementation, {
      sharedResources: [" file ", "file", "gpu"],
      requiredCapabilities: ["acp.codex"],
      promptMarkdown: markdown
    }),
    readback: block(implementation, {
      sharedResources: ["file", "gpu"],
      requiredCapabilities: ["acp.codex"],
      promptMarkdown: markdown
    }),
    expectedImplementation: {
      parallel: { sharedResources: ["file", "gpu"] },
      requirements: { capabilities: ["acp.codex"] }
    }
  },
  {
    name: "review planning and dependencies",
    edit: block(review, {
      reviewRequired: false,
      maxFeedbackCycles: 0,
      reviewHook: { ...hook, args: [...hook.args] },
      dependsOn: []
    }),
    readback: block(review, {
      reviewRequired: false,
      maxFeedbackCycles: 0,
      reviewHook: { ...hook, args: [...hook.args] },
      dependsOn: []
    }),
    expectedReview: { depends_on: [], review: { required: false, maxFeedbackCycles: 0, hook } }
  }
]) {
  it(`settles one ${name} edit after reopening, preserving both exact history endpoints`, async () => {
    const { root, canvas } = await canvasWithRedoBranch("canvas only");
    const store = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(store.indexPath);
    const snapshot = async () => {
      const { manifest, graph } = await loadPlanGraphPackage(canvas);
      const node = manifest.nodes[0];
      return {
        files: {
          manifest: await readFile(canvas.manifestFile),
          task: await readFile(join(canvas.packageDir, node.prompt)),
          block: await readFile(join(canvas.packageDir, node.blocks[0].prompt)),
          edges: manifest.edges
        },
        node,
        version: graph.graphVersion,
        history: {
          rows: db.prepare("SELECT * FROM operation_log ORDER BY id").all(),
          undo: (await store.log.latestUndoable())?.id,
          redo: (await store.log.latestRedoable())?.id
        },
        pending: db.prepare("SELECT * FROM pending_project_graph_edit").all()
      };
    };
    try {
      const original = await snapshot();
      expect(original.files.edges).toEqual(originalEdges);
      expect(original.history).toMatchObject({
        rows: [{ id: 1, undone_at: expect.any(String) }],
        undo: undefined,
        redo: 1
      });
      db.exec(
        "CREATE TRIGGER reject_stage BEFORE INSERT ON pending_project_graph_edit BEGIN SELECT RAISE(ABORT, 'stage refused'); END"
      );
      try {
        await expect(runCanvasInFreshProcess(root, "edit", edit)).rejects.toThrow("stage refused");
      } finally {
        db.exec("DROP TRIGGER reject_stage");
      }
      expect(await snapshot()).toEqual(original);
      db.exec(
        "CREATE TRIGGER reject_append BEFORE INSERT ON operation_log BEGIN SELECT RAISE(ABORT, 'append refused'); END"
      );
      try {
        await expect(runCanvasInFreshProcess(root, "edit", edit)).rejects.toThrow("append refused");
      } finally {
        db.exec("DROP TRIGGER reject_append");
      }
      const interrupted = await snapshot();
      expect(interrupted.pending).toHaveLength(1);
      expect(interrupted.history).toEqual(original.history);
      expect(interrupted.files.edges).toEqual(originalEdges);
      if (expectedTask) expect(interrupted.node).toMatchObject(expectedTask);
      if (expectedImplementation)
        expect(interrupted.node.blocks[0]).toMatchObject(expectedImplementation);
      if (expectedReview) expect(interrupted.node.blocks[1]).toMatchObject(expectedReview);
      if (edit.fields.promptMarkdown !== undefined)
        expect(interrupted.files[edit.type === "updateTaskFields" ? "task" : "block"]).toEqual(
          Buffer.from(markdown)
        );
      for (const wrong of [
        { ...readback, baseGraphVersion: "unrelated" },
        { ...readback, fields: { ...readback.fields, executor: "manual" } },
        block("T-002#B-001", { ...readback.fields }),
        block(implementation, { promptMarkdown: "different" })
      ]) {
        await expect(
          executePlanGraphCommand({ projectRoot: canvas, command: wrong })
        ).resolves.toMatchObject(conflict);
        expect(await snapshot()).toEqual(interrupted);
      }
      if (name === "task executor") {
        await writeFile(canvas.manifestFile, original.files.manifest);
        const atSource = await snapshot();
        expect(atSource).toEqual({ ...original, pending: interrupted.pending });
        await expect(
          runCanvasInFreshProcess(root, "edit", task({ executor: "manual" }))
        ).resolves.toMatchObject(conflict);
        expect(await snapshot()).toEqual(atSource);
        await writeFile(canvas.manifestFile, interrupted.files.manifest);
      }
      await expect(
        runCanvasInFreshProcess(root, "edit", {
          ...readback,
          baseGraphVersion: interrupted.version
        })
      ).resolves.toMatchObject({ ok: true, operationId: 2 });
      const target = await snapshot();
      expect(target.files).toEqual(interrupted.files);
      expect(target.pending).toEqual([]);
      expect(target.history).toMatchObject({
        rows: [{ id: 2, undone_at: null }],
        undo: 2,
        redo: undefined
      });
      await expect(runCanvasInFreshProcess(root, "edit", edit)).resolves.toMatchObject({
        ok: true,
        changedPaths: []
      });
      expect(await snapshot()).toEqual(target);
      await expect(runCanvasInFreshProcess(root, "undo")).resolves.toMatchObject({
        ok: true,
        operationId: 2,
        graphVersion: original.version
      });
      expect(await snapshot()).toEqual({
        ...original,
        history: {
          rows: [{ ...target.history.rows[0], undone_at: expect.any(String) }],
          undo: undefined,
          redo: 2
        }
      });
      await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject({
        ok: true,
        operationId: 2,
        graphVersion: target.version
      });
      expect(await snapshot()).toEqual(target);
      if (name === "implementation planning and Prompt") {
        await expect(
          executePlanGraphCommand({
            projectRoot: canvas,
            command: block(implementation, { promptMarkdown: "later" })
          })
        ).resolves.toMatchObject({ ok: true, operationId: 3 });
        await expect(runCanvasInFreshProcess(root, "undo")).resolves.toMatchObject({
          ok: true,
          operationId: 3
        });
        expect((await snapshot()).files).toEqual(target.files);
      }
    } finally {
      db.close();
    }
  }, 60000);
}

it("replays the complete public task, implementation and review field sets in order", async () => {
  const { root, canvas } = await canvasWithRedoBranch("canvas only");
  const changes = [
    task({
      title: "Task updated",
      promptMarkdown: markdown,
      acceptance: ["First", "Second"],
      executor: "codex"
    }),
    block(implementation, {
      title: "Block updated",
      promptMarkdown: "implementation\r\n",
      executor: "manual",
      sharedResources: ["one", "two"],
      requiredCapabilities: ["linux"]
    }),
    block(review, {
      dependsOn: [],
      reviewRequired: false,
      maxFeedbackCycles: 0,
      reviewHook: { ...hook, args: [...hook.args] }
    })
  ];
  for (const schema of planGraphCommandSchema.options) {
    const type = schema.shape.type.value;
    if (type !== "updateTaskFields" && type !== "updateBlockFields") continue;
    if (!("fields" in schema.shape)) throw new Error(`Missing ${type} fields contract`);
    const sampled = changes
      .filter((command) => command.type === type)
      .flatMap(({ fields }) => Object.keys(fields));
    expect([...new Set(sampled)].sort()).toEqual(
      Object.keys(schema.shape.fields.shape)
        .filter((key) => key !== "basePromptHash")
        .sort()
    );
  }
  async function files() {
    const { manifest } = await loadPlanGraphPackage(canvas);
    const node = manifest.nodes[0];
    return {
      manifest: await readFile(canvas.manifestFile),
      prompts: await Promise.all(
        [node.prompt, ...node.blocks.map((b) => b.prompt)].map((path) =>
          readFile(join(canvas.packageDir, path))
        )
      ),
      edges: manifest.edges
    };
  }
  const snapshots = [await files()];
  for (const change of changes) {
    const result =
      change.type === "updateTaskFields"
        ? await updateTaskFields(canvas, change.taskId, change.fields)
        : await updateBlockFields(canvas, change.blockRef, change.fields);
    expect(result).toMatchObject({ ok: true });
    snapshots.push(await files());
  }
  const { manifest } = await loadPlanGraphPackage(canvas);
  expect(manifest.nodes[0]).toMatchObject({
    title: "Task updated",
    executor: "codex",
    acceptance: ["First", "Second"],
    blocks: [
      {
        title: "Block updated",
        executor: "manual",
        parallel: { sharedResources: ["one", "two"] },
        requirements: { capabilities: ["linux"] }
      },
      { depends_on: [], review: { required: false, maxFeedbackCycles: 0, hook } }
    ]
  });
  expect(snapshots[3].prompts).toEqual([
    Buffer.from(markdown),
    Buffer.from("implementation\r\n"),
    snapshots[0].prompts[2]
  ]);
  for (const snap of snapshots) expect(snap.edges).toEqual(originalEdges);
  for (let step = changes.length; step > 0; step--) {
    await expect(runCanvasInFreshProcess(root, "undo")).resolves.toMatchObject({
      ok: true,
      operationId: step + 1
    });
    expect(await files()).toEqual(snapshots[step - 1]);
  }
  for (let step = 1; step <= changes.length; step++) {
    await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject({
      ok: true,
      operationId: step + 1
    });
    expect(await files()).toEqual(snapshots[step]);
  }
}, 60000);
