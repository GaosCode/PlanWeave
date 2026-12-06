import { describe, expect, it } from "vitest";
import {
  buildSearchIndexFromCanvasIndexes,
  createDesktopSearchDocument,
  mergeSearchIndexBodies,
  searchDesktopSearchIndex,
  searchDesktopSearchIndexWithTruncation,
  type DesktopSearchDocument,
  type DesktopSearchDocumentInput,
  type DesktopSearchIndex
} from "../desktop/graph/searchIndexModel.js";
import type { DesktopSearchResultKind } from "../desktop/types.js";

function searchIndex(documents: DesktopSearchDocument[]): DesktopSearchIndex {
  return {
    documents,
    diagnostics: []
  };
}

function searchDocument(
  overrides: Partial<DesktopSearchDocumentInput> & { ref: string }
): DesktopSearchDocument {
  return createDesktopSearchDocument({
    kind: "task",
    canvasId: "default",
    canvasName: "Default",
    title: "Search document",
    body: "",
    ...overrides
  });
}

function matchingDocuments(count: number): DesktopSearchDocument[] {
  return Array.from({ length: count }, (_, index) =>
    searchDocument({
      ref: `T-${String(index).padStart(3, "0")}`,
      title: `Limit match ${index}`,
      body: "limit needle"
    })
  );
}

describe("desktop search index model", () => {
  it("preserves document references, order and diagnostics across a 150000-document canvas", () => {
    const documents = matchingDocuments(150_000);
    const first = { code: "first_notice", message: "Large canvas", path: "large" };
    const next = { code: "next_notice", message: "Small canvas", path: "small" };
    const sibling = searchDocument({ ref: "sibling-first", canvasId: "small" });
    const combined = buildSearchIndexFromCanvasIndexes([
      { documents, diagnostics: [first] },
      { documents: [sibling], diagnostics: [{ ...first }, next] }
    ]);
    expect(combined.documents).toHaveLength(150_001);
    expect(documents.every((doc, index) => combined.documents[index] === doc)).toBe(true);
    expect(combined.documents[0]!.ref).toBe("T-000");
    expect(combined.documents[149_999]!.ref).toBe("T-149999");
    expect(combined.documents[150_000]).toBe(sibling);
    expect(combined.diagnostics).toEqual([first, next]);
    expect(buildSearchIndexFromCanvasIndexes([])).toEqual({ documents: [], diagnostics: [] });
  });

  it("ranks exact title matches ahead of title includes and body-only matches", () => {
    const results = searchDesktopSearchIndex(
      searchIndex([
        searchDocument({ ref: "body", title: "Body only", body: "rank needle" }),
        searchDocument({ ref: "title-includes", title: "Implement rank needle", body: "" }),
        searchDocument({ ref: "title-exact", title: "rank needle", body: "" })
      ]),
      "rank needle"
    );

    expect(results.map((result) => result.ref)).toEqual(["title-exact", "title-includes", "body"]);
  });

  it("ranks title includes ahead of body includes", () => {
    const results = searchDesktopSearchIndex(
      searchIndex([
        searchDocument({ ref: "body-first", title: "Body first", body: "title priority needle" }),
        searchDocument({ ref: "title-second", title: "Title priority needle", body: "" })
      ]),
      "priority needle"
    );

    expect(results.map((result) => result.ref)).toEqual(["title-second", "body-first"]);
  });

  it("ranks prompt task block and feedback matches ahead of historical result body matches", () => {
    const documents: DesktopSearchDocument[] = [
      searchDocument({
        kind: "run_record",
        ref: "run",
        title: "Run record",
        body: "kind priority needle"
      }),
      searchDocument({
        kind: "review_attempt",
        ref: "review",
        title: "Review attempt",
        body: "kind priority needle"
      }),
      searchDocument({
        kind: "feedback",
        ref: "feedback",
        title: "Feedback",
        body: "kind priority needle"
      }),
      searchDocument({ kind: "block", ref: "block", title: "Block", body: "kind priority needle" }),
      searchDocument({ kind: "task", ref: "task", title: "Task", body: "kind priority needle" }),
      searchDocument({
        kind: "prompt",
        ref: "prompt",
        title: "Prompt",
        body: "kind priority needle"
      })
    ];

    const results = searchDesktopSearchIndex(searchIndex(documents), "priority needle");

    expect(results.map((result) => result.ref)).toEqual([
      "feedback",
      "block",
      "task",
      "prompt",
      "run",
      "review"
    ]);
  });

  it("uses original document order as the final stable tie breaker", () => {
    const results = searchDesktopSearchIndex(
      searchIndex([
        searchDocument({ ref: "first", title: "First", body: "stable order needle" }),
        searchDocument({ ref: "second", title: "Second", body: "stable order needle" }),
        searchDocument({ ref: "third", title: "Third", body: "stable order needle" })
      ]),
      "order needle"
    );

    expect(results.map((result) => result.ref)).toEqual(["first", "second", "third"]);
    const limited = searchDesktopSearchIndexWithTruncation(
      searchIndex([
        searchDocument({ ref: "first", title: "Same", body: "stable order needle" }),
        searchDocument({ ref: "second", title: "Same", body: "stable order needle" }),
        searchDocument({ ref: "third", title: "Same", body: "stable order needle" })
      ]),
      "order needle",
      { limit: 2 }
    );
    expect(limited.results.map((result) => result.ref)).toEqual(["first", "second"]);
    expect(limited.truncated).toBe(true);
  });

  it("ranks by preview length semantics without raw whitespace or over-limit text drift", () => {
    const results = searchDesktopSearchIndex(
      searchIndex([
        searchDocument({
          ref: "long-preview",
          title: "Long preview",
          body: `needle ${"x".repeat(300)}`
        }),
        searchDocument({
          ref: "trimmed-preview",
          title: "Trimmed preview",
          body: `needle${" ".repeat(500)}`
        })
      ]),
      "needle"
    );

    expect(results.map((result) => result.ref)).toEqual(["trimmed-preview", "long-preview"]);
  });

  it.each([
    0, 99, 100, 101
  ])("distinguishes %i matches from overflowing the default limit", (count) => {
    const index = searchIndex(matchingDocuments(count));
    const projection = searchDesktopSearchIndexWithTruncation(index, "limit needle");
    expect(projection.results).toHaveLength(Math.min(count, 100));
    expect(projection.truncated).toBe(count > 100);
    expect(searchDesktopSearchIndex(index, "limit needle")).toEqual(projection.results);
    expect(searchDesktopSearchIndexWithTruncation(index, "  ")).toEqual({
      results: [],
      truncated: false
    });
  });

  it("clamps search limits to the supported range", () => {
    const index = searchIndex(matchingDocuments(105));

    for (const [limit, displayed] of [
      [150, 100],
      [0, 1],
      [-5, 1],
      [2.9, 2],
      [Number.POSITIVE_INFINITY, 100],
      [Number.NaN, 100]
    ]) {
      const projection = searchDesktopSearchIndexWithTruncation(
        searchIndex(matchingDocuments(displayed)),
        "limit needle",
        { limit }
      );
      expect(projection.results).toHaveLength(displayed);
      expect(projection.truncated).toBe(false);
      expect(
        searchDesktopSearchIndexWithTruncation(
          searchIndex(matchingDocuments(displayed + 1)),
          "limit needle",
          { limit }
        ).truncated
      ).toBe(true);
    }
    expect(searchDesktopSearchIndex(index, "limit needle")).toHaveLength(100);
    expect(searchDesktopSearchIndex(index, "limit needle", { limit: 150 })).toHaveLength(100);
    expect(searchDesktopSearchIndex(index, "limit needle", { limit: 0 })).toHaveLength(1);
    expect(searchDesktopSearchIndex(index, "limit needle", { limit: -5 })).toHaveLength(1);
    expect(searchDesktopSearchIndex(index, "limit needle", { limit: 2.9 })).toHaveLength(2);
    expect(
      searchDesktopSearchIndex(index, "limit needle", { limit: Number.POSITIVE_INFINITY })
    ).toHaveLength(100);
    expect(searchDesktopSearchIndex(index, "limit needle", { limit: Number.NaN })).toHaveLength(
      100
    );
  });

  it("returns only the requested limit after ranking matches", () => {
    const results = searchDesktopSearchIndex(
      searchIndex([
        searchDocument({ ref: "body", title: "Body only", body: "rank limit needle" }),
        searchDocument({ ref: "title-includes", title: "Implement rank limit needle", body: "" }),
        searchDocument({ ref: "title-exact", title: "rank limit needle", body: "" })
      ]),
      "rank limit needle",
      { limit: 2 }
    );

    expect(results.map((result) => result.ref)).toEqual(["title-exact", "title-includes"]);
  });

  it("keeps kind and canvas filters active when limit is applied", () => {
    const documents: DesktopSearchDocument[] = [
      searchDocument({
        kind: "task",
        ref: "default-task",
        canvasId: "default",
        body: "filter needle"
      }),
      searchDocument({
        kind: "block",
        ref: "default-block",
        canvasId: "default",
        body: "filter needle"
      }),
      searchDocument({ kind: "task", ref: "other-task", canvasId: "other", body: "filter needle" })
    ];
    const kinds: DesktopSearchResultKind[] = ["task"];

    const results = searchDesktopSearchIndex(searchIndex(documents), "filter needle", {
      canvasId: "default",
      kinds,
      limit: 5
    });

    expect(results.map((result) => result.ref)).toEqual(["default-task"]);
    expect(
      searchDesktopSearchIndexWithTruncation(searchIndex(documents), "filter needle", {
        canvasId: "default",
        kinds,
        limit: 1
      })
    ).toMatchObject({ results, truncated: false });
    expect(
      searchDesktopSearchIndexWithTruncation(searchIndex(documents), "filter needle", {
        canvasId: "default",
        limit: 1
      }).truncated
    ).toBe(true);
    expect(
      searchDesktopSearchIndexWithTruncation(searchIndex(documents), "filter needle", {
        kinds,
        limit: 1
      }).truncated
    ).toBe(true);
  });

  it("matches prompt documents by body and ignores prompt titles", () => {
    expect(
      searchDesktopSearchIndex(
        searchIndex([
          searchDocument({
            kind: "prompt",
            ref: "prompt-title-only",
            title: "Prompt title needle",
            body: "Prompt body without the query"
          })
        ]),
        "title needle",
        { kinds: ["prompt"] }
      )
    ).toEqual([]);

    const results = searchDesktopSearchIndex(
      searchIndex([
        searchDocument({
          kind: "prompt",
          ref: "prompt-body",
          title: "Prompt title without the query",
          body: "Prompt body needle"
        })
      ]),
      "body needle",
      { kinds: ["prompt"] }
    );

    expect(results.map((result) => result.ref)).toEqual(["prompt-body"]);
  });

  it("returns title match metadata before body metadata for non-prompt documents", () => {
    const results = searchDesktopSearchIndex(
      searchIndex([
        searchDocument({
          ref: "title-and-body",
          title: "Implement searchable needle",
          body: "Body also contains needle"
        })
      ]),
      "needle"
    );

    expect(results[0]).toMatchObject({
      ref: "title-and-body",
      match: {
        field: "title",
        start: "Implement searchable ".length,
        length: "needle".length,
        excerpt: "Implement searchable needle",
        excerptStart: 0
      }
    });
  });

  it("returns body match metadata when title does not match", () => {
    const results = searchDesktopSearchIndex(
      searchIndex([
        searchDocument({
          ref: "body-only",
          title: "Body only",
          body: "Body source before needle and after"
        })
      ]),
      "needle"
    );

    expect(results[0]).toMatchObject({
      ref: "body-only",
      match: {
        field: "body",
        start: "Body source before ".length,
        length: "needle".length,
        excerpt: "Body source before needle and after",
        excerptStart: 0
      }
    });
  });

  it("returns prompt body match metadata while ignoring prompt title matches", () => {
    const results = searchDesktopSearchIndex(
      searchIndex([
        searchDocument({
          kind: "prompt",
          ref: "prompt-body-match",
          title: "Prompt title needle",
          body: "Prompt body contains needle"
        })
      ]),
      "needle",
      { kinds: ["prompt"] }
    );

    expect(results[0]).toMatchObject({
      ref: "prompt-body-match",
      match: {
        field: "body",
        start: "Prompt body contains ".length,
        length: "needle".length,
        excerpt: "Prompt body contains needle",
        excerptStart: 0
      }
    });
  });

  it("returns historical result body match metadata", () => {
    const results = searchDesktopSearchIndex(
      searchIndex([
        searchDocument({
          kind: "run_record",
          ref: "run-record",
          title: "T-001/blocks/B-001/runs/RUN-001/report.md",
          body: "Run output contains needle"
        })
      ]),
      "needle",
      { kinds: ["run_record"] }
    );

    expect(results[0]).toMatchObject({
      ref: "run-record",
      match: {
        field: "body",
        start: "Run output contains ".length,
        length: "needle".length,
        excerpt: "Run output contains needle",
        excerptStart: 0
      }
    });
  });

  it("returns a bounded match excerpt that contains the query", () => {
    const results = searchDesktopSearchIndex(
      searchIndex([
        searchDocument({
          ref: "long-body",
          title: "Long body",
          body: `${"before ".repeat(30)}needle ${"after ".repeat(30)}`
        })
      ]),
      "needle"
    );

    expect(results[0].match?.excerpt).toContain("needle");
    expect(results[0].match?.excerpt.length).toBeLessThanOrEqual(120);
  });

  describe.each(["title", "body"] as const)("Unicode search ranges in %s", (field) => {
    const prefix = "preface ".repeat(30);
    it.each([
      { source: "İX", query: "x", start: 1, text: "X" },
      { source: "İX", query: "İ", start: 0, text: "İ" },
      { source: "İX", query: "i", start: 0, text: "İ" },
      { source: "İX", query: "\u0307", start: 0, text: "İ" },
      { source: "İX", query: "\u0307x", start: 0, text: "İX" },
      { source: "😀İX", query: "X", start: 3, text: "X" },
      { source: "İ😀X", query: "😀", start: 1, text: "😀" },
      { source: "İ😀X", query: "\ude00", start: 2, text: "\ude00" },
      { source: "İΟΣ", query: "ος", start: 1, text: "ΟΣ" },
      { source: "İxX", query: "X", start: 1, text: "x" },
      { source: "ABC中文", query: "bc中", start: 1, text: "BC中" },
      {
        source: prefix + "İX" + " after".repeat(30),
        query: "x",
        start: prefix.length + 1,
        text: "X"
      }
    ])("maps $query at original offset $start in $source", ({ source, query, start, text }) => {
      const document = searchDocument({ ref: "T-001", title: "", body: "", [field]: source });
      const [result] = searchDesktopSearchIndex(searchIndex([document]), query);
      const match = result!.match!;
      expect(match).toMatchObject({ field, start, length: text.length });
      expect(source.slice(match.start, match.start + match.length)).toBe(text);
      const relative = match.start - match.excerptStart;
      expect(match.excerpt.slice(relative, relative + match.length)).toBe(text);
      expect(match.excerpt).toBe(
        source.slice(match.excerptStart, match.excerptStart + match.excerpt.length)
      );
      if (source.startsWith(prefix)) expect(match.excerptStart).toBeGreaterThan(0);
    });

    it("keeps whole-string contextual casing for final sigma", () => {
      const document = searchDocument({ ref: "T-001", title: "", body: "", [field]: "İΟΣ" });
      expect(searchDesktopSearchIndex(searchIndex([document]), "οσ")).toEqual([]);
    });
  });

  it.each([
    {
      edge: "left",
      body: `${"p".repeat(100)}😀${"a".repeat(54)}NeedleLeft${"t".repeat(150)}`,
      query: "NeedleLeft",
      from: 102,
      to: 221
    },
    {
      edge: "right",
      body: `NeedleRight${"a".repeat(108)}😀${"b".repeat(100)}`,
      query: "NeedleRight",
      from: 0,
      to: 119
    },
    {
      edge: "both",
      body: `${"p".repeat(100)}😀${"a".repeat(54)}NeedleBoth${"t".repeat(54)}🪐more`,
      query: "NeedleBoth",
      from: 102,
      to: 220
    }
  ])("keeps the $edge excerpt boundary inside complete code points", ({
    body,
    query,
    from,
    to
  }) => {
    const document = searchDocument({ ref: "T-001", title: "", body });
    const [result] = searchDesktopSearchIndex(searchIndex([document]), query);
    const match = result!.match!;
    expect(body.isWellFormed()).toBe(true);
    expect(match.excerpt.isWellFormed()).toBe(true);
    expect(match.excerpt.length).toBeLessThanOrEqual(120);
    expect(match.excerptStart).toBe(from);
    expect(match.excerpt).toBe(body.slice(from, to));
    expect(match.start).toBe(body.indexOf(query));
    expect(match.length).toBe(query.length);
    const relative = match.start - match.excerptStart;
    expect(match.excerpt.slice(relative, relative + match.length)).toBe(query);
  });

  it("keeps match excerpt offsets aligned with the original source", () => {
    const body = `${"alpha\n".repeat(20)}wide   needle\tmatch ${"omega ".repeat(20)}`;
    const results = searchDesktopSearchIndex(
      searchIndex([
        searchDocument({
          ref: "spaced-body",
          title: "Spaced body",
          body
        })
      ]),
      "needle"
    );
    const match = results[0].match;

    expect(match).toBeDefined();
    expect(match?.excerpt).toBe(
      body.slice(match.excerptStart, match.excerptStart + match.excerpt.length)
    );
    expect(
      match?.excerpt.slice(
        match.start - match.excerptStart,
        match.start - match.excerptStart + match.length
      )
    ).toBe("needle");
  });

  it("uses body excerpts when the body matches and title excerpts only for title-only matches", () => {
    const results = searchDesktopSearchIndex(
      searchIndex([
        searchDocument({
          ref: "body-and-title",
          title: "Title needle",
          body: "Body needle source"
        }),
        searchDocument({
          ref: "title-only",
          title: "Title-only needle source",
          body: "Body without the query"
        })
      ]),
      "needle"
    );

    expect(results.find((result) => result.ref === "body-and-title")?.excerpt).toBe(
      "Body needle source"
    );
    expect(results.find((result) => result.ref === "title-only")?.excerpt).toBe(
      "Title-only needle source"
    );
  });

  it("keeps body-only prompt and result matches out of summary-only indexes until body hydration is merged", () => {
    const summary = searchIndex([
      searchDocument({
        kind: "prompt",
        tier: "summary",
        ref: "T-001",
        targetRef: "T-001",
        title: "Prompt title hydration needle",
        body: ""
      }),
      searchDocument({
        kind: "run_record",
        tier: "summary",
        ref: "T-001/blocks/B-001/runs/RUN-001/report.md",
        title: "T-001/blocks/B-001/runs/RUN-001/report.md",
        body: ""
      })
    ]);
    const hydrated = mergeSearchIndexBodies(
      summary,
      searchIndex([
        searchDocument({
          kind: "prompt",
          tier: "body",
          ref: "T-001",
          targetRef: "T-001",
          title: "Prompt title hydration needle",
          body: "Prompt hydrated body needle"
        }),
        searchDocument({
          kind: "run_record",
          tier: "body",
          ref: "T-001/blocks/B-001/runs/RUN-001/report.md",
          title: "T-001/blocks/B-001/runs/RUN-001/report.md",
          body: "Result hydrated body needle"
        })
      ])
    );

    expect(
      searchDesktopSearchIndex(summary, "hydrated body needle", { kinds: ["prompt", "run_record"] })
    ).toEqual([]);
    const results = searchDesktopSearchIndex(hydrated, "hydrated body needle", {
      kinds: ["prompt", "run_record"]
    });

    expect(results.map((result) => result.kind)).toEqual(["prompt", "run_record"]);
    expect(results[0]).toMatchObject({
      ref: "T-001",
      match: {
        field: "body",
        excerpt: "Prompt hydrated body needle"
      }
    });
    expect(results[1]).toMatchObject({
      ref: "T-001/blocks/B-001/runs/RUN-001/report.md",
      match: {
        field: "body",
        excerpt: "Result hydrated body needle"
      }
    });
  });
});
