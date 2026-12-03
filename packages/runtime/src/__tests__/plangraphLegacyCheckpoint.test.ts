import { open, readFile, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { legacyLayoutCachePath } from "../plangraph/sqlite/legacyLayoutSearch.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import { originalEdges, runCanvasInFreshProcess } from "./canvasDependencyHistoryTestHelpers.js";
import { finishUndo, legacyPlanningEdit } from "./legacyLayoutHistoryTestHelpers.js";

it.each([
  "signed bit flip",
  "signed bit flip and external edit",
  "unsigned bit flip",
  "signed exhaustion",
  "unsigned exhaustion"
])("revalidates %s across public history sessions", async (damage) => {
  const { root, store, db, canvas, snapshot, expected, saved } = await legacyPlanningEdit(18);
  const path = legacyLayoutCachePath(store.indexPath);
  let cache = await openDatabase(path);
  try {
    cache.exec(`CREATE TABLE legacy_field_layout_search(proof_key TEXT PRIMARY KEY,next_candidate TEXT NOT NULL,witness TEXT);
      CREATE TRIGGER stop_search BEFORE UPDATE ON legacy_field_layout_search
      WHEN CAST(OLD.next_candidate AS INTEGER) >= 100000
      BEGIN SELECT RAISE(ABORT,'stop at checkpoint'); END`);
    await expect(runCanvasInFreshProcess(root, "undo")).rejects.toThrow(/stop at checkpoint/);
    cache.exec("DROP TRIGGER stop_search");
    const row = cache.prepare("SELECT * FROM legacy_field_layout_search").get();
    expect(row?.witness).toBeNull();
    const key = String(row?.proof_key);
    const from = String(row?.next_candidate);
    expect(from).toMatch(/^10\d{4}$/);
    const unsigned = damage.startsWith("unsigned");
    if (unsigned && row && "checkpoint_digest" in row)
      cache.exec("ALTER TABLE legacy_field_layout_search DROP COLUMN checkpoint_digest");
    cache.exec(
      "INSERT INTO legacy_field_layout_search(proof_key,next_candidate,witness) VALUES('other','57',NULL)"
    );
    const other = () =>
      cache.prepare("SELECT * FROM legacy_field_layout_search WHERE proof_key='other'").get();
    const unrelated = other();
    const next = damage.endsWith("exhaustion") ? String(2 ** 18 + 18 + 1) : `18${from.slice(2)}`;
    if (damage.endsWith("exhaustion")) {
      cache
        .prepare("UPDATE legacy_field_layout_search SET next_candidate=? WHERE proof_key=?")
        .run(next, key);
    } else {
      cache.close();
      try {
        const bytes = await readFile(path);
        const text = Buffer.from(key + from);
        const offset = bytes.indexOf(text);
        expect(offset).toBeGreaterThan(0);
        expect(bytes.lastIndexOf(text)).toBe(offset);
        const bit = offset + key.length + 1;
        const file = await open(path, "r+");
        try {
          await file.write(Buffer.from([bytes[bit] ^ 8]), 0, 1, bit);
        } finally {
          await file.close();
        }
      } finally {
        cache = await openDatabase(path);
      }
    }
    expect(cache.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(
      cache
        .prepare("SELECT next_candidate FROM legacy_field_layout_search WHERE proof_key=?")
        .get(key)?.next_candidate
    ).toBe(next);
    const before = await snapshot();
    expect(before.bytes).toEqual(saved);
    expect(before.edges).toEqual(originalEdges);
    expect(before.cursors).toEqual([1, undefined]);
    expect(before.tables[0]).toHaveLength(1);
    expect(before.tables[0][0]).toMatchObject({ id: 1, undone_at: null });
    if (damage.endsWith("external edit")) {
      const changed = JSON.parse(saved.toString());
      changed.nodes[1].title = "External title";
      await writeFile(canvas.manifestFile, JSON.stringify(changed));
      const external = await snapshot();
      await expect(finishUndo(root)).resolves.toMatchObject({
        ok: false,
        diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
      });
      expect(await snapshot()).toEqual(external);
      await writeFile(canvas.manifestFile, saved);
    }
    const undo = await finishUndo(root);
    expect(undo).toMatchObject({ ok: true, operationId: 1 });
    if (!unsigned) expect(row?.checkpoint_digest).toMatch(/^[0-9a-f]{64}$/);
    const undone = await snapshot();
    const verified = { ...before.tables[0][0], graph_version_before: undo.graphVersion };
    expect(undone).toMatchObject({
      bytes: expected,
      prompts: before.prompts,
      edges: originalEdges,
      cursors: [undefined, 1]
    });
    expect(undone.tables[0]).toEqual([{ ...verified, undone_at: expect.any(String) }]);
    await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject({
      ok: true,
      operationId: 1
    });
    const redone = await snapshot();
    expect(redone).toMatchObject({
      bytes: saved,
      prompts: before.prompts,
      edges: originalEdges,
      cursors: [1, undefined]
    });
    expect(redone.tables[0]).toEqual([verified]);
    expect(other()).toEqual({ checkpoint_digest: null, ...unrelated });
  } finally {
    cache.close();
    db.close();
  }
}, 60000);
