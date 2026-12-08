import { describe, it, expect, beforeAll, afterEach, vi } from "vite-plus/test";

import { DbError, type DbQuery } from "@atscript/db";
import { MongoAdapter } from "../mongo-adapter";
import { mongoRequireEveryTerm } from "../mongo-search";
import { createTestSpace, prepareFixtures } from "./test-utils";

// `|` in a `$search` term joins words into a group of alternatives. Classic
// `$text` ORs words and Atlas Search word queries OR their terms, so both
// read the term flat (`|` a separator); under `match "all"` a classic `$text`
// cannot OR inside its required words and refuses a group (NOT_SUPPORTED).

const mongo = createTestSpace();

let search: Record<string, any>;
let options: Record<string, any>;
let aggregate: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  await prepareFixtures();
  search = await import("./fixtures/search-collection.as");
  options = await import("./fixtures/fulltext-options.as");
});

afterEach(() => {
  vi.restoreAllMocks();
});

function adapterOf(Type: unknown): MongoAdapter {
  const adapter = mongo.getAdapter(Type as any) as unknown as MongoAdapter;
  aggregate = vi.fn(() => ({ toArray: async () => [] }));
  vi.spyOn(adapter, "collection", "get").mockReturnValue({ aggregate } as never);
  return adapter;
}

function firstStage(): Record<string, any> {
  const pipeline = aggregate.mock.calls.at(-1)![0] as Record<string, any>[];
  return pipeline[0]!;
}

const EMPTY: DbQuery = { filter: {}, controls: {} };

describe("[mongo] classic $text — groups of alternatives", () => {
  it("default match: the term is flat — | is a separator", async () => {
    // protects: `$text` ORs words already; the alternatives become words
    const adapter = adapterOf(search.Article);
    await adapter.search("cough|coughing dry", EMPTY);
    expect(firstStage()).toEqual({ $match: { $text: { $search: "cough coughing dry" } } });
  });

  it("a term without | is sent as typed", async () => {
    // protects: byte-identical `$search` text
    const adapter = adapterOf(search.Article);
    await adapter.search('  red\t"big  cat"x  ', EMPTY);
    expect(firstStage()).toEqual({ $match: { $text: { $search: '  red\t"big  cat"x  ' } } });
  });

  it('match "all" refuses a group with NOT_SUPPORTED on $search', async () => {
    // protects: no silent half-support — one $text cannot OR inside required words
    const adapter = adapterOf(options.FtoDocV2);
    const error = await adapter.search("кашель|кашля сухой", EMPTY).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DbError);
    expect((error as DbError).code).toBe("NOT_SUPPORTED");
    expect((error as DbError).errors).toEqual([
      {
        path: "$search",
        message:
          'Search index "ft_body" requires every word (@db.index.fulltext.match "all"): MongoDB\'s $text cannot search the alternatives "кашель|кашля"',
      },
    ]);
    expect(aggregate).not.toHaveBeenCalled();
  });

  it('match "all": a group of one renders per token; a | that joins nothing is no group', async () => {
    // protects: only a real group is refused
    const adapter = adapterOf(options.FtoDocV2);
    await adapter.search('кашель "сухой кашель" -нет', EMPTY);
    expect(firstStage()).toEqual({
      $match: { $text: { $search: '"кашель" "сухой кашель" "нет"' } },
    });
    await adapter.search("кашель|", EMPTY);
    expect(firstStage()).toEqual({ $match: { $text: { $search: '"кашель"' } } });
  });

  it("mongoRequireEveryTerm refuses a group, also one of phrases", () => {
    // protects: the refusal lives with the renderer
    expect(() => mongoRequireEveryTerm('"a b"|"c d"', "ft")).toThrow(DbError);
    expect(mongoRequireEveryTerm('"a|b" c', "ft")).toBe('"a|b" "c"');
  });
});

describe("[mongo] Atlas Search — groups of alternatives", () => {
  it("text: the query is flat", async () => {
    // protects: Atlas word queries OR their terms — the alternatives become words
    const adapter = adapterOf(search.Ticket);
    await adapter.search("paymnt|payment late", EMPTY);
    expect(firstStage().$search.text.query).toBe("paymnt payment late");
  });

  it("compound text + autocomplete: every clause reads the flat query", async () => {
    // protects: no clause sees a raw | (an autocomplete analyzer would keep it in a gram)
    const adapter = adapterOf(search.Person);
    await adapter.search("art|arthur", EMPTY);
    const should = firstStage().$search.compound.should as Array<Record<string, any>>;
    const queries = should.map((c) => (c.text ?? c.autocomplete).query);
    expect(new Set(queries)).toEqual(new Set(["art arthur"]));
  });

  it("a term without | is sent as typed", async () => {
    // protects: byte-identical Atlas query
    const adapter = adapterOf(search.Ticket);
    await adapter.search('  late\t"big  fee"x  ', EMPTY);
    expect(firstStage().$search.text.query).toBe('  late\t"big  fee"x  ');
  });
});
