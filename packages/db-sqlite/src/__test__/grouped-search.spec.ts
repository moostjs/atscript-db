import { describe, it, expect, beforeAll, afterEach } from "vite-plus/test";
import { AtscriptDbTable } from "@atscript/db";

import { SqliteAdapter } from "../sqlite-adapter";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { quoteFtsTerm } from "../fts-term";
import { RecordingDriver, prepareFixtures } from "./test-utils";

// `|` in a `$search` term joins words into a group of alternatives: on FTS5
// a group is `(a OR b)` inside the one MATCH expression, so bm25 and
// `snippet()` read the grouped match too.

/** Records every statement's params. */
class Recorder extends RecordingDriver {
  readonly params: unknown[][] = [];
  override all<T = Record<string, unknown>>(sql: string, params?: unknown[], opts?: any): T[] {
    this.params.push(params ?? []);
    return super.all<T>(sql, params, opts);
  }
}

let fx: Record<string, any>;
let inner: BetterSqlite3Driver | undefined;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/grouped-search.as");
});

afterEach(() => {
  inner?.close();
  inner = undefined;
});

// A word with two stem forms (кашель / кашля): no stemmer, two prefixes.
const ROWS = [
  { id: 1, body: "сухой кашель", alt: "сухой кашель" },
  { id: 2, body: "сухого кашля нет", alt: "сухого кашля нет" },
  { id: 3, body: "кашель влажный", alt: "кашель влажный" },
];

async function setup(record = false) {
  inner = new BetterSqlite3Driver(":memory:");
  const recorder = record ? new Recorder(inner) : undefined;
  const table = new AtscriptDbTable(fx.GrpNote, new SqliteAdapter((recorder ?? inner) as any));
  await table.ensureTable();
  await table.syncIndexes();
  await table.insertMany(ROWS as any);
  return { table, recorder };
}

const ids = (rows: readonly unknown[]) => rows.map((r) => (r as { id: number }).id);

describe("quoteFtsTerm — groups of alternatives", () => {
  it("a group becomes (a OR b); groups are AND-ed, OR-ed under any", () => {
    // protects: the FTS5 rendering of the grammar — the words alone one implicit-AND run,
    // an explicit AND next to a group (FTS5 has no implicit AND around parentheses)
    expect(quoteFtsTerm("кашел*|кашл* сух*")).toBe("сух* AND (кашел* OR кашл*)");
    expect(quoteFtsTerm("x y|z w")).toBe("x w AND (y OR z)");
    expect(quoteFtsTerm("кашел*|кашл* сух*", "any")).toBe("(кашел* OR кашл*) OR сух*");
    expect(quoteFtsTerm("a|b|c")).toBe("(a OR b OR c)");
  });

  it("each alternative keeps its single-token rendering", () => {
    // protects: phrases, quoting and keywords inside a group are what they are outside one
    expect(quoteFtsTerm('"dry cough"|wet night')).toBe('night AND ("dry cough" OR wet)');
    expect(quoteFtsTerm("OR|-2946 title:x|a*")).toBe('("OR" OR "-2946") AND ("title:x" OR a*)');
    expect(quoteFtsTerm('"a|b" c')).toBe('"a|b" c');
  });

  it("drops unsearchable alternatives", () => {
    // protects: `*|a`, `""|a`, a lone `|` never yield an empty group or a syntax error
    expect(quoteFtsTerm("*|a")).toBe("a");
    expect(quoteFtsTerm('""|a b')).toBe("a b");
    expect(quoteFtsTerm("|")).toBe('""');
    expect(quoteFtsTerm("*|**")).toBe('""');
  });

  it("a term without | renders one part per token, joined by a space", () => {
    // protects: byte-identical MATCH text for every |-free term (pinned outputs)
    expect(quoteFtsTerm('  red\t"big  cat"x  ')).toBe('red "big  cat" x');
    expect(quoteFtsTerm('  red\t"big  cat"x  ', "any")).toBe('red OR "big  cat" OR x');
    expect(quoteFtsTerm('a"b c"')).toBe('"a""b" "c"""');
    expect(quoteFtsTerm('"unclosed  ph')).toBe('"""unclosed" ph');
    expect(quoteFtsTerm('x"y"z')).toBe('"x""y""z"');
    expect(quoteFtsTerm("title:x -2946")).toBe('"title:x" "-2946"');
    expect(quoteFtsTerm('"" *')).toBe('""');
    // protects: a |-free term keeps the tokens its tokenizer reduces to nothing
    expect(quoteFtsTerm("сухой — кашель")).toBe('сухой "—" кашель');
    expect(quoteFtsTerm("Эмм Ли", undefined, "trigram")).toBe("Эмм Ли");
  });

  it("a term with | leaves out the tokens the index's tokenizer reduces to nothing", () => {
    // protects: no empty phrase under an explicit AND — word tokenizers need a letter or digit
    expect(quoteFtsTerm("сухой — кашель|кашля")).toBe("сухой AND (кашель OR кашля)");
    expect(quoteFtsTerm("— & кашель|кашля")).toBe("(кашель OR кашля)");
    expect(quoteFtsTerm('dry "- /"|_ 🙂|-2946')).toBe('dry "-2946"');
    // protects: trigram reads every character but needs 3 (`---` is a trigram, `Ли` none)
    expect(quoteFtsTerm("Эмм|Эми Ли", undefined, "trigram")).toBe("(Эмм OR Эми)");
    expect(quoteFtsTerm("--- Ли|Эм*", undefined, "trigram case_sensitive 1")).toBe('"---"');
  });
});

describe("SqliteAdapter — grouped search", () => {
  it("кашел*|кашл* сух* finds every form of the word next to the other word, in bm25 order", async () => {
    // protects: the downstream repro — one search, ranked by bm25 across both forms
    const { table } = await setup();
    const rows = await table.search("кашел*|кашл* сух*", {});
    expect(ids(rows).toSorted((a, b) => a - b)).toEqual([1, 2]);
    const bm25 = inner!.all<{ id: number }>(
      `SELECT rowid AS id FROM "grp_notes__fts__grp_all" WHERE "grp_notes__fts__grp_all" MATCH ? ORDER BY bm25("grp_notes__fts__grp_all")`,
      ["сух* AND (кашел* OR кашл*)"],
    );
    expect(ids(rows)).toEqual(ids(bm25));
    expect((await table.searchWithCount("кашел*|кашл* сух*", {})).count).toBe(2);
  });

  it("the fill pass кашел*|кашл*|сух* finds all three", async () => {
    // protects: one group of three alternatives
    const { table } = await setup();
    expect(ids(await table.search("кашел*|кашл*|сух*", {})).toSorted((a, b) => a - b)).toEqual([
      1, 2, 3,
    ]);
  });

  it("ranks a row found through the second form above a weaker one found through the first", async () => {
    // protects: one bm25 over the group — not one search per form, ranked by form
    const { table } = await setup();
    await table.insertMany([
      { id: 4, body: "кашель кашель кашель долгий упорный ночной утренний", alt: "-" },
      { id: 5, body: "кашля", alt: "-" },
    ] as any);
    const rows = await table.search("кашел*|кашл*", {});
    expect(ids(rows).indexOf(5)).toBeLessThan(ids(rows).indexOf(4));
  });

  it("$snippet marks the hits of the grouped match", async () => {
    // protects: snippet() reads the same MATCH expression as the search
    const { table, recorder } = await setup(true);
    const rows = await table.search("кашел*|кашл* сух*", {
      filter: {},
      controls: { $snippet: "body", $sort: { id: 1 } },
    });
    expect(rows.map((r) => r.$snippet)).toEqual([
      [{ text: "сухой", hit: true }, { text: " " }, { text: "кашель", hit: true }],
      [
        { text: "сухого", hit: true },
        { text: " " },
        { text: "кашля", hit: true },
        { text: " нет" },
      ],
    ]);
    // every MATCH of the search binds the one expression
    const matches = recorder!.params
      .flat()
      .filter((p) => typeof p === "string" && p.includes("OR"));
    expect(matches.length).toBeGreaterThanOrEqual(2);
    expect(new Set(matches)).toEqual(new Set(["сух* AND (кашел* OR кашл*)"]));
  });

  it("no term with | raises an FTS5 syntax error", async () => {
    // protects: the grouped expression stays valid FTS5 whatever the user typed
    const { table } = await setup();
    for (const term of [
      "|",
      "a|",
      "|a",
      "a||b",
      "(|)",
      "*|*",
      'a|"',
      '"a|b"|c d',
      "OR|AND NOT|NEAR",
      "-a|b c",
      "a|b c|d e",
      "title:x|^y",
      "a|b|c",
    ]) {
      await expect(table.search(term, {}), term).resolves.toBeDefined();
      await expect(table.search(term, {}, "grp_any"), term).resolves.toBeDefined();
    }
  });

  it('under match "any" the groups are OR-ed', async () => {
    // protects: the index's match mode combines groups as it combines words
    const { table } = await setup();
    expect(ids(await table.search("влаж*|нет", {}, "grp_any")).toSorted((a, b) => a - b)).toEqual([
      2, 3,
    ]);
    expect(
      ids(await table.search("влаж*|нет сух*", {}, "grp_any")).toSorted((a, b) => a - b),
    ).toEqual([1, 2, 3]);
    expect(ids(await table.search("влаж*|нет сух*", {}, "grp_all"))).toEqual([2]);
  });

  it("punctuation, symbols and emoji in a grouped term do not empty the match", async () => {
    // protects: unicode61 reduces `—`, `&`, `🙂` … to nothing — an empty phrase AND-ed matched no row
    const { table } = await setup();
    await table.insertMany([
      { id: 4, body: "dry cough & wet", alt: "-" },
      { id: 5, body: "dry cold", alt: "-" },
      { id: 6, body: "wet cough", alt: "-" },
    ] as any);
    const found = async (term: string) =>
      ids(await table.search(term, {})).toSorted((a, b) => a - b);
    expect(await found("сухой — кашель|кашля")).toEqual([1]);
    expect(await found("dry cough|cold - wet")).toEqual([4]);
    for (const p of ["—", "-", "&", "/", "_", "🙂", "—|-"]) {
      expect(await found(`dry ${p} cough|cold`), p).toEqual([4, 5]);
    }
  });

  it("a grouped term whose words alone reduce to nothing searches its groups", async () => {
    // protects: an entirely-empty implicit-AND run disappears instead of zeroing the match
    const { table } = await setup();
    for (const index of ["grp_all", "grp_any"]) {
      const rows = await table.search("— & кашель|кашля", {}, index);
      expect(
        ids(rows).toSorted((a, b) => a - b),
        index,
      ).toEqual([1, 2, 3]);
    }
  });

  it("trigram: a grouped term ignores a word shorter than 3 characters", async () => {
    // protects: trigram's "a term under 3 characters is ignored among several" holds with |
    inner = new BetterSqlite3Driver(":memory:");
    const adapter = new SqliteAdapter(inner, { ftsTokenizers: { none: "trigram" } });
    const table = new AtscriptDbTable(fx.GrpPerson, adapter);
    await table.ensureTable();
    await table.syncIndexes();
    await table.insertMany([
      { id: 1, name: "Эмма Стоун" },
      { id: 2, name: "Эми Адамс" },
      { id: 3, name: "Ли Мин" },
    ] as any);
    expect(ids(await table.search("Эмм|Эми Ли", {})).toSorted((a, b) => a - b)).toEqual([1, 2]);
  });
});
