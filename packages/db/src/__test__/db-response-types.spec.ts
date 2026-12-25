import { describe, it, expectTypeOf } from "vite-plus/test";

import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import type { DbReadQuery, NavPropsOf } from "../types";
import type { AtscriptDbTable } from "../table/db-table";
import type { AtscriptDbReadable, DbResponse } from "../table/db-readable";
import type { AtscriptDbView } from "../table/db-view";
import type { Author } from "./fixtures/rel-author.as";
import type { ProfileTable, UsersTable } from "./fixtures/test-table.as";
import type { Uniquery } from "../index";

declare const usersTable: AtscriptDbTable<typeof UsersTable>;
declare const authorTable: AtscriptDbTable<typeof Author>;

type Returns<F extends (...args: any) => any> = Awaited<ReturnType<F>>;

// ── DbResponse alias ────────────────────────────────────────────────────────

describe("DbResponse — type alias", () => {
  it("preserves all fields when the table has no nav props", () => {
    type Q = { filter: { email: string } };
    type Result = DbResponse<UsersTable, NavPropsOf<typeof UsersTable>, Q>;

    expectTypeOf<Result>().toEqualTypeOf<UsersTable>();
    expectTypeOf<Result>().toHaveProperty("email").toEqualTypeOf<string>();
  });

  it("strips nav props when no $with is requested", () => {
    type Q = { filter: { id: number } };
    type Result = DbResponse<Author, NavPropsOf<typeof Author>, Q>;

    expectTypeOf<Result>().toHaveProperty("id").toEqualTypeOf<number>();
    expectTypeOf<Result>().toHaveProperty("name").toEqualTypeOf<string>();
    expectTypeOf<Result>().not.toHaveProperty("posts");
  });

  it("includes nav props when explicitly requested via $with", () => {
    type Q = { controls: { $with: [{ name: "posts" }] } };
    type Result = DbResponse<Author, NavPropsOf<typeof Author>, Q>;

    expectTypeOf<Result>().toHaveProperty("id").toEqualTypeOf<number>();
    expectTypeOf<Result>().toHaveProperty("posts");
  });
});

// Per-method assertions are inlined because `expectTypeOf` with a generic `R`
// loses `keyof R` precision — so we can't factor them into a helper.

describe("Reading methods — nav-prop-free table returns full data", () => {
  type Q = { filter: { email: string } };

  it("findOne", () => {
    type R = NonNullable<Returns<typeof usersTable.findOne<Q>>>;
    expectTypeOf<R>().toHaveProperty("id").toEqualTypeOf<number>();
    expectTypeOf<R>().toHaveProperty("email").toEqualTypeOf<string>();
    expectTypeOf<R>().toHaveProperty("status").toEqualTypeOf<string>();
  });

  it("findById", () => {
    type R = NonNullable<Returns<typeof usersTable.findById>>;
    expectTypeOf<R>().toHaveProperty("id").toEqualTypeOf<number>();
    expectTypeOf<R>().toHaveProperty("email").toEqualTypeOf<string>();
  });

  it("findMany", () => {
    type R = Returns<typeof usersTable.findMany<Q>>[number];
    expectTypeOf<R>().toHaveProperty("id").toEqualTypeOf<number>();
    expectTypeOf<R>().toHaveProperty("email").toEqualTypeOf<string>();
  });

  it("findManyWithCount", () => {
    type R = Returns<typeof usersTable.findManyWithCount<Q>>;
    expectTypeOf<R>().toHaveProperty("count").toEqualTypeOf<number>();
    expectTypeOf<R["data"][number]>().toHaveProperty("id").toEqualTypeOf<number>();
    expectTypeOf<R["data"][number]>().toHaveProperty("email").toEqualTypeOf<string>();
  });

  it("search", () => {
    type R = Returns<typeof usersTable.search<Q>>[number];
    expectTypeOf<R>().toHaveProperty("id").toEqualTypeOf<number>();
    expectTypeOf<R>().toHaveProperty("email").toEqualTypeOf<string>();
  });

  it("searchWithCount", () => {
    type R = Returns<typeof usersTable.searchWithCount<Q>>;
    expectTypeOf<R>().toHaveProperty("count").toEqualTypeOf<number>();
    expectTypeOf<R["data"][number]>().toHaveProperty("email").toEqualTypeOf<string>();
  });

  it("vectorSearch", () => {
    type R = Returns<typeof usersTable.vectorSearch<Q>>[number];
    expectTypeOf<R>().toHaveProperty("id").toEqualTypeOf<number>();
    expectTypeOf<R>().toHaveProperty("email").toEqualTypeOf<string>();
    // since 0.1.183 — every vector row carries the portable score
    expectTypeOf<R>().toHaveProperty("$score").toEqualTypeOf<number>();
  });

  it("vectorSearchWithCount", () => {
    type R = Returns<typeof usersTable.vectorSearchWithCount<Q>>;
    expectTypeOf<R>().toHaveProperty("count").toEqualTypeOf<number>();
    expectTypeOf<R["data"][number]>().toHaveProperty("email").toEqualTypeOf<string>();
    expectTypeOf<R["data"][number]>().toHaveProperty("$score").toEqualTypeOf<number>();
  });
});

describe("Reading methods — strip nav props when $with is omitted", () => {
  type Q = { filter: { id: number } };

  it("findOne", () => {
    type R = NonNullable<Returns<typeof authorTable.findOne<Q>>>;
    expectTypeOf<R>().toHaveProperty("id").toEqualTypeOf<number>();
    expectTypeOf<R>().toHaveProperty("name").toEqualTypeOf<string>();
    expectTypeOf<R>().not.toHaveProperty("posts");
  });

  it("findById", () => {
    type R = NonNullable<Returns<typeof authorTable.findById>>;
    expectTypeOf<R>().toHaveProperty("id").toEqualTypeOf<number>();
    expectTypeOf<R>().toHaveProperty("name").toEqualTypeOf<string>();
    expectTypeOf<R>().not.toHaveProperty("posts");
  });

  it("findMany", () => {
    type R = Returns<typeof authorTable.findMany<Q>>[number];
    expectTypeOf<R>().toHaveProperty("id").toEqualTypeOf<number>();
    expectTypeOf<R>().not.toHaveProperty("posts");
  });

  it("findManyWithCount", () => {
    type R = Returns<typeof authorTable.findManyWithCount<Q>>;
    expectTypeOf<R>().toHaveProperty("count").toEqualTypeOf<number>();
    expectTypeOf<R["data"][number]>().toHaveProperty("id").toEqualTypeOf<number>();
    expectTypeOf<R["data"][number]>().not.toHaveProperty("posts");
  });

  it("search", () => {
    type R = Returns<typeof authorTable.search<Q>>[number];
    expectTypeOf<R>().toHaveProperty("id").toEqualTypeOf<number>();
    expectTypeOf<R>().not.toHaveProperty("posts");
  });

  it("searchWithCount", () => {
    type R = Returns<typeof authorTable.searchWithCount<Q>>;
    expectTypeOf<R>().toHaveProperty("count").toEqualTypeOf<number>();
    expectTypeOf<R["data"][number]>().not.toHaveProperty("posts");
  });

  it("vectorSearch", () => {
    type R = Returns<typeof authorTable.vectorSearch<Q>>[number];
    expectTypeOf<R>().toHaveProperty("id").toEqualTypeOf<number>();
    expectTypeOf<R>().not.toHaveProperty("posts");
  });

  it("vectorSearchWithCount", () => {
    type R = Returns<typeof authorTable.vectorSearchWithCount<Q>>;
    expectTypeOf<R>().toHaveProperty("count").toEqualTypeOf<number>();
    expectTypeOf<R["data"][number]>().not.toHaveProperty("posts");
  });
});

describe("Reading methods — include requested nav props via $with", () => {
  type Q = { controls: { $with: [{ name: "posts" }] }; filter: {} };

  it("findOne includes the requested nav prop", () => {
    type R = NonNullable<Returns<typeof authorTable.findOne<Q>>>;
    expectTypeOf<R>().toHaveProperty("id").toEqualTypeOf<number>();
    expectTypeOf<R>().toHaveProperty("posts");
  });

  it("findMany includes the requested nav prop", () => {
    type R = Returns<typeof authorTable.findMany<Q>>[number];
    expectTypeOf<R>().toHaveProperty("posts");
  });

  it("findManyWithCount includes the requested nav prop", () => {
    type R = Returns<typeof authorTable.findManyWithCount<Q>>["data"][number];
    expectTypeOf<R>().toHaveProperty("posts");
  });

  it("search includes the requested nav prop", () => {
    type R = Returns<typeof authorTable.search<Q>>[number];
    expectTypeOf<R>().toHaveProperty("posts");
  });

  it("vectorSearch includes the requested nav prop", () => {
    type R = Returns<typeof authorTable.vectorSearch<Q>>[number];
    expectTypeOf<R>().toHaveProperty("posts");
    expectTypeOf<R>().toHaveProperty("$score").toEqualTypeOf<number>();
  });
});

// ── $select narrows the row (since 0.1.207) ─────────────────────────────────

declare const profilesTable: AtscriptDbTable<typeof ProfileTable>;

describe("Reading methods — a literal $select array narrows the row", () => {
  it("DbResponse keeps only the selected fields", () => {
    type Q = { controls: { $select: ["id", "email"] } };
    type Result = DbResponse<UsersTable, NavPropsOf<typeof UsersTable>, Q>;
    expectTypeOf<Result>().toEqualTypeOf<Pick<UsersTable, "id" | "email">>();
  });

  it("findMany / findOne / findManyWithCount / search narrow by an inline literal", async () => {
    if (Math.random() > 2) {
      const rows = await usersTable.findMany({ controls: { $select: ["id", "name"] } });
      expectTypeOf(rows[0]!.name).toEqualTypeOf<string>();
      // @ts-expect-error "status" was not selected
      void rows[0]!.status;
      const one = await usersTable.findOne({ filter: { id: 1 }, controls: { $select: ["email"] } });
      // @ts-expect-error "name" was not selected
      void one?.name;
      const page = await usersTable.findManyWithCount({ controls: { $select: ["id"] } });
      expectTypeOf<keyof (typeof page.data)[number]>().toEqualTypeOf<"id">();
      const found = await usersTable.search("x", { controls: { $select: ["bio"] } });
      expectTypeOf<keyof (typeof found)[number]>().toEqualTypeOf<"bio">();
    }
  });

  it("keeps the $with relations next to the selected fields", () => {
    type Q = { controls: { $select: ["name"]; $with: [{ name: "posts" }] } };
    type R = Returns<typeof authorTable.findMany<Q>>[number];
    expectTypeOf<keyof R>().toEqualTypeOf<"name" | "posts">();
  });

  it("a dotted path keeps its top-level field whole", async () => {
    if (Math.random() > 2) {
      const rows = await profilesTable.findMany({ controls: { $select: ["id", "contact.email"] } });
      expectTypeOf(rows[0]!.contact).toEqualTypeOf<ProfileTable["contact"]>();
      expectTypeOf<keyof (typeof rows)[number]>().toEqualTypeOf<"id" | "contact">();
    }
  });

  it("keeps the full row for the object form, an empty or a non-literal array, no $select", () => {
    type Full = DbResponse<UsersTable, NavPropsOf<typeof UsersTable>, {}>;
    type Of<Q> = DbResponse<UsersTable, NavPropsOf<typeof UsersTable>, Q>;
    expectTypeOf<Of<{ controls: { $select: { id: 1 } } }>>().toEqualTypeOf<Full>();
    expectTypeOf<Of<{ controls: { $select: { bio: 0 } } }>>().toEqualTypeOf<Full>();
    expectTypeOf<Of<{ controls: { $select: [] } }>>().toEqualTypeOf<Full>();
    expectTypeOf<Of<{ controls: { $select: string[] } }>>().toEqualTypeOf<Full>();
    expectTypeOf<Of<{ controls: {} }>>().toEqualTypeOf<Full>();
    expectTypeOf<Of<Uniquery>>().toEqualTypeOf<Full>();
  });

  it("an untyped row stays as it is", () => {
    expectTypeOf<DbResponse<unknown, {}, { controls: { $select: ["a"] } }>>().toBeUnknown();
  });
});

// ── Closed read controls (since 0.1.213) ────────────────────────────────────

declare const untypedTable: AtscriptDbTable;

/** Generic code reading a table of any `T`: a query built at run time is a `DbReadQuery<any, any>`. */
function readAny<T extends TAtscriptAnnotatedType>(
  table: AtscriptDbReadable<T>,
  q: DbReadQuery<any, any>,
) {
  return [
    table.findMany(q),
    table.count(q),
    table.search("x", q),
    table.vectorSearch([1], q),
    table.geoSearchWithCount([0, 0], q),
  ];
}

describe("Reading methods — closed read controls", () => {
  it("refuses a misspelled control keyword, alone or beside valid ones", () => {
    if (Math.random() > 2) {
      // @ts-expect-error "$sortt" is no control keyword
      void usersTable.findMany({ controls: { $sortt: { id: 1 } } });
      // @ts-expect-error "$sortt" beside a valid keyword
      void usersTable.findMany({ controls: { $limit: 5, $sortt: { id: 1 } } });
      // @ts-expect-error findOne
      void usersTable.findOne({ controls: { $select: ["id"], $sortt: { id: 1 } } });
      // @ts-expect-error count
      void usersTable.count({ controls: { $limit: 5, $sortt: { id: 1 } } });
      // @ts-expect-error findManyWithCount
      void usersTable.findManyWithCount({ controls: { $skip: 5, $limitt: 5 } });
      // @ts-expect-error search
      void usersTable.search("x", { controls: { $rank: false, $limitt: 5 } });
      // @ts-expect-error vectorSearch
      void usersTable.vectorSearch([1, 2], { controls: { $threshold: 0.5, $limitt: 5 } });
      // @ts-expect-error vectorSearch, the index-name form
      void usersTable.vectorSearch("idx", [1, 2], { controls: { $threshold: 0.5, $limitt: 5 } });
      // @ts-expect-error geoSearch
      void usersTable.geoSearch([0, 0], { controls: { $maxDistance: 100, $limitt: 5 } });
      // @ts-expect-error findById
      void usersTable.findById(1, { controls: { $select: ["id"], $sortt: { id: 1 } } });
    }
  });

  it("accepts every read keyword", () => {
    if (Math.random() > 2) {
      void usersTable.findMany({
        filter: { status: "active" },
        controls: {
          $select: ["id", "email"],
          $sort: { createdAt: -1 },
          $nulls: { bio: "last" },
          $rowOrder: { id: 1 },
          $skip: 10,
          $limit: 5,
          $count: false,
          $having: {},
        },
      });
      void authorTable.findOne({
        controls: { $with: [{ name: "posts", controls: { $limit: 3 } }] },
      });
      void usersTable.count({ filter: { status: "active" }, controls: { $limit: 1 } });
      void usersTable.search("x", { controls: { $rank: false, $sort: { id: 1 } } }, "idx");
      void usersTable.searchWithCount("x", { controls: { $rank: false, $fuzzy: 1, $limit: 5 } });
      void usersTable.vectorSearch([1, 2], { controls: { $threshold: 0.8, $limit: 5 } });
      void usersTable.vectorSearchWithCount("idx", [1, 2], { controls: { $threshold: 0.8 } });
      void usersTable.geoSearch([0, 0], { controls: { $maxDistance: 5000, $minDistance: 10 } });
      void usersTable.geoSearchWithCount("geo", [0, 0], { controls: { $maxDistance: 5000 } });
      void usersTable.findById(1, { controls: { $select: ["id"] }, lock: "update" });
    }
  });

  it("dotted $with names load the relation they start with", async () => {
    if (Math.random() > 2) {
      const rows = await authorTable.findMany({
        controls: {
          $with: ["posts.author", { name: "posts.comments", controls: { $limit: 3 } }],
        },
      });
      expectTypeOf(rows[0]!).toHaveProperty("posts");
      void authorTable.findById(1, { controls: { $with: ["posts.author"] } });
      // @ts-expect-error no such relation
      void authorTable.findMany({ controls: { $with: ["nope.author"] } });
      // @ts-expect-error no such relation
      void authorTable.findMany({ controls: { $with: [{ name: "nope.author" }] } });
      // @ts-expect-error an entry without dots stays checked
      void authorTable.findMany({ controls: { $with: [{ name: "posts", filter: { nope: 1 } }] } });
    }
  });

  it("findMany() and count() need no query, on a view neither", async () => {
    if (Math.random() > 2) {
      const authors = await authorTable.findMany();
      expectTypeOf(authors[0]!).not.toHaveProperty("posts");
      expectTypeOf(authors[0]!).toHaveProperty("id");
      const view = {} as AtscriptDbView<typeof UsersTable>;
      expectTypeOf((await view.findMany())[0]!).toHaveProperty("email");
      expectTypeOf(await view.count()).toEqualTypeOf<number>();
      expectTypeOf(await authorTable.count()).toEqualTypeOf<number>();
    }
  });

  it("generic code passes a query built at run time as DbReadQuery<any, any>", () => {
    expectTypeOf(readAny).toBeFunction();
  });

  it("an untyped table passes any $-keyword through", () => {
    if (Math.random() > 2) {
      void untypedTable.findMany({ controls: { $limit: 5, $custom: 1 } });
      void untypedTable.findOne({ controls: { $anything: true } });
      void untypedTable.search("x", { controls: { $rank: false, $custom: 1 } });
    }
  });
});
