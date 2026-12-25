import { describe, it, expect, beforeAll } from "vite-plus/test";

import { groupLcid, stems } from "../fulltext/languages";
import {
  ENSURE_CATALOG_SQL,
  createFullTextSql,
  desiredFullText,
  dropFullTextSql,
  fullTextDefinition,
  liveFullText,
} from "../fulltext/plan";
import { bindTable, prepareFixtures } from "./test-utils";

// The table's one full-text index: what the model wants, what the server
// has, and their DDL.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/fulltext.as");
});

/** Every LCID of 2025; 2022 lacks Finnish (1035) and Hungarian (1038). */
const ALL_2025 = new Set([
  0, 1030, 1031, 1033, 1035, 1036, 1038, 1040, 1043, 1044, 1048, 1049, 1053, 1055, 2070, 3082,
]);
const ALL_2022 = new Set([...ALL_2025].filter((l) => l !== 1035 && l !== 1038));

function plan(type: string, over: Partial<Parameters<typeof desiredFullText>[0]> = {}) {
  const { table } = bindTable(fx[type]);
  return desiredFullText({
    table: table.tableName,
    indexes: table.indexes,
    pkCols: table.primaryKeys as string[],
    isView: false,
    fullTextInstalled: true,
    available: ALL_2025,
    ...over,
  });
}

describe("languages", () => {
  it("each group's LCID: its language's, English unset, neutral for none or a language the server lacks", () => {
    expect(groupLcid({}, undefined)).toBe(1033);
    expect(groupLcid({ language: "english" }, undefined)).toBe(1033);
    expect(groupLcid({ language: "russian" }, ALL_2025)).toBe(1049);
    expect(groupLcid({ language: "none" }, ALL_2025)).toBe(0);
    expect(groupLcid({ language: "finnish" }, ALL_2025)).toBe(1035);
    expect(groupLcid({ language: "finnish" }, ALL_2022)).toBe(0);
    expect(groupLcid({ language: "norwegian" }, ALL_2022)).toBe(1044);
  });

  it("word forms only with a language the server has, never for none or unset", () => {
    expect(stems({}, 1033)).toBe(false);
    expect(stems({ language: "english" }, 1033)).toBe(true);
    expect(stems({ language: "none" }, 0)).toBe(false);
    expect(stems({ language: "finnish" }, 0)).toBe(false);
  });
});

describe("desiredFullText", () => {
  it("the text members, sorted, each in its group's language; SYSTEM stop list", () => {
    expect(plan("FtPlain")).toEqual({
      columns: [
        { name: "body", lcid: 1033 },
        { name: "title", lcid: 1033 },
      ],
      stoplist: "SYSTEM",
      warnings: [],
    });
    expect(plan("FtRussian")?.columns.map((c) => c.lcid)).toEqual([1049, 1049]);
    expect(plan("FtEnglish")?.columns.map((c) => c.lcid)).toEqual([1033, 1033]);
  });

  it("language none: neutral, no stop list", () => {
    expect(plan("FtNone")).toMatchObject({
      columns: [
        { name: "body", lcid: 0 },
        { name: "title", lcid: 0 },
      ],
      stoplist: "OFF",
      warnings: [],
    });
  });

  it("integer members are left out; an index of integer members only wants none", () => {
    expect(plan("FtNumbers")?.columns).toEqual([{ name: "title", lcid: 1033 }]);
    expect(plan("FtCodes")).toBeUndefined();
  });

  it("none for a key of two columns, a view, a server without Full-Text Search", () => {
    expect(plan("FtPairs")).toBeUndefined();
    expect(plan("FtPlain", { isView: true })).toBeUndefined();
    expect(plan("FtPlain", { fullTextInstalled: false })).toBeUndefined();
  });

  it("a language the server lacks: neutral, with a warning", () => {
    expect(plan("FtFinnish")?.columns).toEqual([{ name: "title", lcid: 1035 }]);
    expect(plan("FtFinnish", { available: ALL_2022 })).toEqual({
      columns: [{ name: "title", lcid: 0 }],
      stoplist: "SYSTEM",
      warnings: [
        '[atscript/db-mssql] fulltext index "ft_finnish_ft": this SQL Server has no finnish word breaker (LCID 1035) — its fields are indexed without a language (no word forms)',
      ],
    });
  });

  it("groups share the index: a column takes its first group's language, none turns the stop list off", () => {
    expect(plan("FtMixed")).toEqual({
      columns: [
        { name: "body", lcid: 1033 },
        { name: "note", lcid: 1049 },
        { name: "tags", lcid: 0 },
        { name: "title", lcid: 1033 },
      ],
      stoplist: "OFF",
      warnings: [
        '[atscript/db-mssql] fulltext index "ft_mixed_ru": "title" is indexed in english (index "ft_mixed_en"); SQL Server keeps one language per column',
        '[atscript/db-mssql] table "ft_mixed": a fulltext index of language "none" turns the stop list off for the table\'s one full-text index — stop words stay searchable in every group',
      ],
    });
  });
});

/** A row of LIVE_FULLTEXT_SQL. */
const row = (col: string, stoplist: number | null, lang = 1033) => ({
  catalog: "atscript__fulltext",
  stoplist,
  stoplistName: stoplist ? `list_${stoplist}` : null,
  col,
  lang,
  key: "id",
});

describe("definitions and DDL", () => {
  it("fullTextDefinition compares the columns, their languages and the stop list", () => {
    expect(fullTextDefinition(plan("FtPlain")!)).toBe("body:1033,title:1033|SYSTEM");
    expect(fullTextDefinition(plan("FtNone")!)).toBe("body:0,title:0|OFF");
  });

  it("liveFullText: stop list 0 is SYSTEM, NULL is OFF, another one is custom (by its name)", () => {
    expect(liveFullText([])).toBeUndefined();
    expect(liveFullText([row("title", 0), row("body", 0)])).toEqual({
      catalog: "atscript__fulltext",
      definition: "body:1033,title:1033|SYSTEM",
      columns: ["body", "title"],
      key: "id",
      shape: {
        columns: [
          { name: "body", lcid: 1033 },
          { name: "title", lcid: 1033 },
        ],
        stoplist: "SYSTEM",
      },
    });
    expect(liveFullText([row("title", null, 0)])?.definition).toBe("title:0|OFF");
    const custom = liveFullText([row("title", 5)])!;
    expect(custom.definition).toBe('title:1033|"list_5"');
    // re-created as it is
    expect(createFullTextSql('"t"', custom.shape, "PK_t")).toBe(
      `CREATE FULLTEXT INDEX ON "t" ("title" LANGUAGE 1033) KEY INDEX "PK_t" ON "atscript__fulltext" WITH (CHANGE_TRACKING = AUTO, STOPLIST = "list_5")`,
    );
  });

  it("fullTextDefinition sorts the columns by name", () => {
    const columns = [
      { name: "title", lcid: 1033 },
      { name: "body", lcid: 1049 },
    ];
    expect(fullTextDefinition({ columns, stoplist: "SYSTEM" })).toBe("body:1049,title:1033|SYSTEM");
  });

  it("the statements", () => {
    expect(ENSURE_CATALOG_SQL).toBe(
      `IF NOT EXISTS (SELECT 1 FROM sys.fulltext_catalogs WHERE name = N'atscript__fulltext') CREATE FULLTEXT CATALOG "atscript__fulltext"`,
    );
    expect(createFullTextSql('"fto_docs"', plan("FtPlain")!, "PK_fto_docs")).toBe(
      `CREATE FULLTEXT INDEX ON "fto_docs" ("body" LANGUAGE 1033, "title" LANGUAGE 1033) KEY INDEX "PK_fto_docs" ON "atscript__fulltext" WITH (CHANGE_TRACKING = AUTO, STOPLIST = SYSTEM)`,
    );
    expect(dropFullTextSql('"s"."t"')).toBe(`DROP FULLTEXT INDEX ON "s"."t"`);
  });
});
