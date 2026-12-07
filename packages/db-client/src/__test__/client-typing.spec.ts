/**
 * Typing-only assertions for the `Client<T>` public surface. The tests don't
 * exercise runtime — they exist so the TS compiler errors out if the generic
 * inference regresses (e.g. someone widens `action()` back to `unknown` or
 * removes `$with` narrowing on `query()`).
 *
 * Every block is wrapped in a no-op `if (false)` so the call expressions
 * type-check but never reach `fetch()`.
 */
import { describe, it, expectTypeOf } from "vite-plus/test";

import { Client } from "../client";
import type { ClientLike, TDbSnippetPart } from "../index";

// Synthetic Atscript-shaped type. Inlined here (not imported) to keep the
// brand fields explicit and stable across fixture regeneration.
declare class Post {
  id: number;
  title: string;
  body: string;
  // Generated classes declare their nav props as optional fields.
  author?: Author;
  tags?: Tag[];
  static __is_atscript_annotated_type: true;
  static type: { __dataType?: Post };
  static __ownProps: { id: number; title: string; body: string };
  static __navProps: { author?: Author; tags?: Tag[] };
  static __pk: number;
}
declare class Author {
  id: number;
  name: string;
}
declare class Tag {
  id: number;
  label: string;
}
// A table and a writable view over it (`ownerName` is the view's own, host-computed).
declare class Ticket {
  id: number;
  title: string;
  ownerId?: number;
  version: number;
  static __is_atscript_annotated_type: true;
  static type: { __dataType?: Ticket };
  static __ownProps: { id: number; title: string; ownerId?: number; version: number };
  static __navProps: Record<never, never>;
  static __pk: number;
}
declare class TicketRow {
  id: number;
  title: string;
  ownerId?: number;
  version: number;
  ownerName?: string;
  static __is_atscript_annotated_type: true;
  static type: { __dataType?: TicketRow };
  static __ownProps: {
    id: number;
    title: string;
    ownerId?: number;
    version: number;
    ownerName?: string;
  };
  static __navProps: Record<never, never>;
  static __pk: number;
}

describe("Client<T> — generic typing (compile-only assertions)", () => {
  it("query() narrows the response type by the literal $with array", () => {
    if (!shouldRun()) {
      const c = new Client<typeof Post>("/api/posts");

      const noWith = c.query();
      type NoWithRow = Awaited<typeof noWith>[number];
      // Own-prop fields are present on the row type even with no $with.
      expectTypeOf<NoWithRow>().toHaveProperty("id");
      expectTypeOf<NoWithRow>().toHaveProperty("title");
      expectTypeOf<NoWithRow>().toHaveProperty("body");

      const withAuthor = c.query({
        controls: { $with: [{ name: "author" }] as const },
      });
      // Own-prop fields remain present.
      type Row = Awaited<typeof withAuthor>[number];
      expectTypeOf<Row>().toHaveProperty("id");
      expectTypeOf<Row>().toHaveProperty("title");
      // Listed `$with` relation appears on the row type.
      expectTypeOf<Row>().toHaveProperty("author");
    }
  });

  // Since 0.1.165: row fields keep their types on a table with nav props (before,
  // every field was `unknown` — the response collapsed to an index signature),
  // and a `$with` names its relation without `as const`, readonly arrays included.
  it("row fields keep their declared types; $with narrows without as const", () => {
    if (!shouldRun()) {
      const c = new Client<typeof Post>("/api/posts");

      type NoWithRow = Awaited<ReturnType<typeof c.query>>[number];
      expectTypeOf<NoWithRow["title"]>().toEqualTypeOf<string>();
      expectTypeOf<NoWithRow["id"]>().toEqualTypeOf<number>();
      expectTypeOf<NoWithRow>().not.toHaveProperty("author");

      const plain = c.query({ controls: { $with: [{ name: "author" }] } });
      type Row = Awaited<typeof plain>[number];
      expectTypeOf<Row["title"]>().toEqualTypeOf<string>();
      expectTypeOf<Row["author"]>().toEqualTypeOf<Author | undefined>();
      expectTypeOf<Row>().not.toHaveProperty("tags");

      const ro = c.query({ controls: { $with: [{ name: "tags" }] as const } });
      type RoRow = Awaited<typeof ro>[number];
      expectTypeOf<RoRow["tags"]>().toEqualTypeOf<Tag[] | undefined>();
      expectTypeOf<RoRow>().not.toHaveProperty("author");

      const page = c.pages({ controls: { $with: [{ name: "author" }] } });
      type PageRow = Awaited<typeof page>["data"][number];
      expectTypeOf<PageRow["body"]>().toEqualTypeOf<string>();
      expectTypeOf<PageRow["author"]>().toEqualTypeOf<Author | undefined>();

      const one = c.one(1, { controls: { $with: [{ name: "author" }] } });
      type OneRow = NonNullable<Awaited<typeof one>>;
      expectTypeOf<OneRow["title"]>().toEqualTypeOf<string>();
      expectTypeOf<OneRow["author"]>().toEqualTypeOf<Author | undefined>();
    }
  });

  it("one() narrows the same way as query() and accepts the typed PK", () => {
    if (!shouldRun()) {
      const c = new Client<typeof Post>("/api/posts");

      const r = c.one(42, { controls: { $with: [{ name: "author" }] as const } });
      type Row = NonNullable<Awaited<typeof r>>;
      expectTypeOf<Row>().toHaveProperty("author");

      // PK must accept the typed `__pk` shape (number for Post).
      void c.one(123);
      // @ts-expect-error wrong PK type
      void c.one("a-string-pk");
    }
  });

  it("action() rejects scalar identifiers at compile time", () => {
    if (!shouldRun()) {
      const c = new Client<typeof Post>("/api/posts");

      // OK — object identifier.
      void c.action("block", { id: 42 });
      // OK — array of identifier objects.
      void c.action("lock", [{ id: 1 }, { id: 2 }]);
      // OK — table-level (no identifier).
      void c.action("refresh");

      // Scalars / arrays of scalars MUST not compile.
      // @ts-expect-error scalar identifier rejected
      void c.action("block", 42);
      // @ts-expect-error string scalar rejected
      void c.action("block", "abc");
      // @ts-expect-error array of scalars rejected
      void c.action("lock", [1, 2, 3]);
      // @ts-expect-error null rejected
      void c.action("block", null);
    }
  });

  it("action()<R> propagates the asserted return shape", () => {
    if (!shouldRun()) {
      const c = new Client<typeof Post>("/api/posts");

      const r = c.action<{ message: string; affected: number }>("block", { id: 42 });
      expectTypeOf(r).resolves.toEqualTypeOf<{ message: string; affected: number }>();

      const u = c.action("block", { id: 42 });
      expectTypeOf(u).resolves.toEqualTypeOf<unknown>();
    }
  });

  it("ungenericated Client<> still compiles with degraded inference", () => {
    if (!shouldRun()) {
      const c = new Client("/api/anything");
      // Falls back to AtscriptClientShape → Record<string, unknown> for Own<T>.
      // Smoke check: these all type-check without errors.
      void c.query();
      void c.action("foo", { id: 1 });
    }
  });
  it("filters accept relational predicates on nav keys only (since 0.1.147)", () => {
    if (!shouldRun()) {
      const c = new Client<typeof Post>("/api/posts");
      void c.query({ filter: { author: { $some: { name: "x" } }, tags: { $none: {} } } });
      void c.count({ filter: { $or: [{ title: "a" }, { author: { $none: {} } }] } });
      void c.pages({ filter: { tags: { $some: { label: "bug" } } } });
      // @ts-expect-error — `title` is not a navigation relation
      void c.query({ filter: { title: { $some: {} } } });
      // @ts-expect-error — unknown key
      void c.query({ filter: { nope: { $some: {} } } });
    }
  });

  it("a vector read ($search + $vector) types $score on every row (since 0.1.183)", () => {
    if (!shouldRun()) {
      const c = new Client<typeof Post>("/api/posts");
      const rows = c.query({ controls: { $search: "cats", $vector: "embedding" } });
      expectTypeOf<Awaited<typeof rows>[number]["$score"]>().toEqualTypeOf<number>();
      const page = c.pages({ controls: { $search: "cats", $vector: "embedding" } }, 1, 5);
      expectTypeOf<Awaited<typeof page>["data"][number]["$score"]>().toEqualTypeOf<number>();

      // A plain or text-only read has no score
      const text = c.query({ controls: { $search: "cats" } });
      expectTypeOf<Awaited<typeof text>[number]>().not.toHaveProperty("$score");
    }
  });

  it("a read with $snippet types $snippet on every row; the field must be one of T", () => {
    // protects: the typed control (a field, or field:size) and the row type
    if (!shouldRun()) {
      const c = new Client<typeof Post>("/api/posts");
      const rows = c.query({ controls: { $search: "cats", $snippet: "body" } });
      expectTypeOf<Awaited<typeof rows>[number]["$snippet"]>().toEqualTypeOf<TDbSnippetPart[]>();
      const page = c.pages({ controls: { $search: "cats", $snippet: "body:32" } }, 1, 5);
      expectTypeOf<Awaited<typeof page>["data"][number]["$snippet"]>().toEqualTypeOf<
        TDbSnippetPart[]
      >();
      // A read without one has none
      const plain = c.query({ controls: { $search: "cats" } });
      expectTypeOf<Awaited<typeof plain>[number]>().not.toHaveProperty("$snippet");
      // @ts-expect-error — `bdy` is not a field
      void c.query({ controls: { $search: "cats", $snippet: "bdy" } });
      // @ts-expect-error — the size is a number
      void c.query({ controls: { $search: "cats", $snippet: "body:many" } });
    }
  });

  it("rows carry optional $actions / $disabledReasons", () => {
    if (!shouldRun()) {
      const c = new Client<typeof Post>("/api/posts");
      const rows = c.query({ controls: { $actions: true } as const });
      type Row = Awaited<typeof rows>[number];
      expectTypeOf<Row["$actions"]>().toEqualTypeOf<string[] | undefined>();
      expectTypeOf<Row["$disabledReasons"]>().toEqualTypeOf<Record<string, string> | undefined>();
    }
  });

  it("literal $sort / $with / $limit keep their types — an index-signature Omit erased them (U6)", () => {
    if (!shouldRun()) {
      const c = new Client<typeof Post>("/api/posts");
      void c.query({ controls: { $sort: { title: 1 }, $limit: 5, $with: [{ name: "author" }] } });
      void c.pages({ controls: { $sort: { id: -1 }, $with: ["tags"] } }, 1, 5);
      void c.one(1, { controls: { $with: [{ name: "author", controls: { $select: ["name"] } }] } });
      // @ts-expect-error — `titel` is not a field
      void c.query({ controls: { $sort: { titel: 1 } } });
      // @ts-expect-error — `autor` is not a relation
      void c.query({ controls: { $with: [{ name: "autor" }] } });
      // @ts-expect-error — `$limit` is a number
      void c.pages({ controls: { $limit: "5" } });
      // @ts-expect-error — `one()` checks its controls the same way
      void c.one(1, { controls: { $with: [{ name: "autor" }] } });
      // @ts-expect-error — `$select` names fields of `T` only
      void c.query({ controls: { $select: ["nope"] } });
    }
  });

  it("a literal $select array narrows the rows of query() / one() / pages() (since 0.1.207)", () => {
    if (!shouldRun()) {
      const c = new Client<typeof Post>("/api/posts");
      const rows = c.query({ controls: { $select: ["id", "title"] } });
      type Row = Awaited<typeof rows>[number];
      expectTypeOf<Row["title"]>().toEqualTypeOf<string>();
      // @ts-expect-error — `body` was not selected
      void (null as unknown as Row).body;
      const one = c.one(1, { controls: { $select: ["title"], $with: [{ name: "author" }] } });
      type One = NonNullable<Awaited<typeof one>>;
      expectTypeOf<One>().toHaveProperty("author");
      // @ts-expect-error — `id` was not selected
      void (null as unknown as One).id;
      const page = c.pages({ controls: { $select: ["body"] } });
      type PageRow = Awaited<typeof page>["data"][number];
      expectTypeOf<PageRow["body"]>().toEqualTypeOf<string>();
      // @ts-expect-error — `title` was not selected
      void (null as unknown as PageRow).title;
      // the object form keeps every field
      const all = c.query({ controls: { $select: { body: 0 } } });
      expectTypeOf<Awaited<typeof all>[number]>().toHaveProperty("title");
    }
  });

  it("Client<T, W>: reads are typed by T (the view), writes by W (its table) (since 0.1.205)", () => {
    if (!shouldRun()) {
      const tickets = new Client<typeof TicketRow, typeof Ticket>("/api/tickets");
      // reads: the view's fields, its host-computed `ownerName` included
      const rows = tickets.query({ controls: { $select: ["title", "ownerName"] } });
      expectTypeOf<Awaited<typeof rows>[number]["ownerName"]>().toEqualTypeOf<string | undefined>();
      const one = tickets.one(1);
      expectTypeOf<NonNullable<Awaited<typeof one>>>().toHaveProperty("ownerName");
      // the row an insert answers is the view's
      const inserted = tickets.insert({ title: "t", ownerId: 2 }, { returning: true });
      expectTypeOf<NonNullable<Awaited<typeof inserted>["row"]>>().toHaveProperty("ownerName");
      // writes: the table's columns
      void tickets.insert({ title: "t", ownerId: 2 });
      void tickets.insert([{ title: "t" }]);
      void tickets.update({ id: 1, title: "renamed" });
      void tickets.replace({ id: 1, title: "t", ownerId: 2, version: 3 });
      void tickets.remove(1);
      // @ts-expect-error — `ownerName` is no column of the table
      void tickets.insert({ title: "t", ownerName: "x" });
      // @ts-expect-error — nor in a bulk insert
      void tickets.insert([{ title: "t", ownerName: "x" }]);
      // @ts-expect-error — nor in a patch
      void tickets.update({ id: 1, ownerName: "x" });
      // @ts-expect-error — nor in a replace
      void tickets.replace({ id: 1, title: "t", ownerId: 2, version: 3, ownerName: "x" });
      // @ts-expect-error — the table's primary key type
      void tickets.remove("1");

      // W defaults to WriteOf<T>, which is T for a model without `__write`
      // (a table, or a view the d.ts does not mark writable): one model reads and writes
      const plain = new Client<typeof TicketRow>("/api/ticket-rows");
      void plain.update({ id: 1, ownerName: "x" });
    }
  });

  it("meta() fields flag host-computed fields; there is no decorations envelope (since 0.1.205)", () => {
    if (!shouldRun()) {
      const c = new Client<typeof Post>("/api/posts");
      const meta = c.meta();
      type Meta = Awaited<typeof meta>;
      expectTypeOf<NonNullable<Meta["fields"][string]["hostComputed"]>>().toEqualTypeOf<true>();
      expectTypeOf<Meta>().not.toHaveProperty("decorations");
      expectTypeOf<Meta["fields"][string]>().not.toHaveProperty("decoration");
    }
  });

  it("closed read controls: a misspelled keyword fails alone or beside valid ones (since 0.1.213)", () => {
    if (!shouldRun()) {
      const c = new Client<typeof Post>("/api/posts");
      // @ts-expect-error — `$sortt` is no control keyword
      void c.query({ controls: { $sortt: { id: 1 } } });
      // @ts-expect-error — beside a valid keyword
      void c.query({ controls: { $limit: 5, $sortt: { id: 1 } } });
      // @ts-expect-error — `pages()`
      void c.pages({ controls: { $limit: 5, $sortt: { id: 1 } } }, 1, 5);
      // @ts-expect-error — `one()`
      void c.one(1, { controls: { $select: ["id"], $sortt: { id: 1 } } });
      // @ts-expect-error — the geo reads
      void c.geoSearch([0, 0], { controls: { $maxDistance: 10, $limitt: 5 } });
      // @ts-expect-error — `ClientLike` checks them the same way
      void ({} as ClientLike<typeof Post>).query({ controls: { $limit: 5, $sortt: { id: 1 } } });

      // every read keyword
      void c.query({
        filter: { title: "x" },
        controls: {
          $select: ["id", "title"],
          $sort: { id: -1 },
          $nulls: { title: "last" },
          $rowOrder: { id: 1 },
          $skip: 5,
          $limit: 5,
          $count: false,
          $having: {},
          $with: [{ name: "author" }],
          $search: "cats",
          $index: "posts_text",
          $vector: "embedding",
          $threshold: 0.8,
          $rank: false,
          $fuzzy: 1,
          $actions: true,
        },
      });
      void c.geoPages([0, 0], {
        controls: { $maxDistance: 5000, $minDistance: 10, $index: "geo" },
      });

      // an untyped client passes any $-keyword through
      void new Client("/api/anything").query({ controls: { $limit: 5, $custom: 1 } });
    }
  });
});

// Non-inlinable false guard — keeps the body type-checked but unreachable at
// runtime, so `fetch` is never invoked from these tests.
function shouldRun(): true {
  return true;
}
