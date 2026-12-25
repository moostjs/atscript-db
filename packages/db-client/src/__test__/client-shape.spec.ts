/**
 * Compile-only: a model generated from a `.as` interface satisfies
 * `AtscriptClientShape` and types the client (`vp lint` type-checks this).
 */
import { describe, it, expectTypeOf } from "vite-plus/test";

import { Client } from "../client";
import type {
  AtscriptClientShape,
  ClientLike,
  IdOf,
  InsertOf,
  NavOf,
  PatchOf,
  WriteOf,
} from "../types";
import type { CsAuthor, CsFeatured, CsPlain, CsPost, CsPostRow } from "./fixtures/client-shape.as";

const never = (): boolean => Math.random() > 2;

describe("generated models as Client<typeof X>", () => {
  it("satisfy AtscriptClientShape, with and without navigation props", () => {
    expectTypeOf<typeof CsPost>().toMatchTypeOf<AtscriptClientShape>();
    expectTypeOf<typeof CsAuthor>().toMatchTypeOf<AtscriptClientShape>();
    expectTypeOf<typeof CsFeatured>().toMatchTypeOf<AtscriptClientShape>(); // `extends`
    expectTypeOf<typeof CsPlain>().toMatchTypeOf<AtscriptClientShape>(); // not a table
    expectTypeOf<IdOf<typeof CsPost>>().toEqualTypeOf<number>();
    expectTypeOf<NavOf<typeof CsPost>>().toHaveProperty("author");
  });

  it("type reads and writes", () => {
    if (never()) {
      const posts = new Client<typeof CsPost>("/api/posts");
      void new Client<typeof CsFeatured>("/api/featured").update({ id: 1, rank: { $inc: 1 } });
      expectTypeOf(posts.one(1)).resolves.toMatchTypeOf<{ title: string } | null>();
      void posts.update({ id: 1, views: { $inc: 1 }, tags: { $insert: ["x"] } });
      const post = {} as CsPost;
      void posts.insert(post);
      // @ts-expect-error unknown field
      void posts.update({ id: 1, nope: 1 });
      // a dotted relation name, checked up to its first dot
      const authors = new Client<typeof CsAuthor>("/api/authors");
      const nested = authors.query({ controls: { $with: ["posts.author"] } });
      expectTypeOf<Awaited<typeof nested>[number]>().toHaveProperty("posts");
      void authors.one(1, { controls: { $with: [{ name: "posts.author" }] } });
      // @ts-expect-error no such relation
      void authors.query({ controls: { $with: ["nope.author"] } });
      // a patch reaches below a single relation
      void posts.update({ id: 1, author: { posts: { $insert: [{ title: "t" }] } } });
      void new Client<typeof CsAuthor>("/api/authors").replace({ id: 1, name: "n" });
      // an id as an object: the primary key or a unique key, which the types do not tell apart
      void posts.one({ id: 1 });
      void posts.one({ title: "t", authorId: 1 }, { controls: { $select: ["id"] } });
      void posts.remove({ title: "t" });
      void posts.availableActions({ title: "t" });
      // @ts-expect-error a scalar is a key's value
      void posts.one("x");
      // @ts-expect-error unknown field
      void posts.one({ nope: 1 });
      // @ts-expect-error of another type
      void posts.remove({ title: 1 });
      expectTypeOf<{ title: "t"; authorId: 1 }>().toMatchTypeOf<InsertOf<typeof CsPost>>();
      expectTypeOf<{ id: 1; title: 2 }>().not.toMatchTypeOf<PatchOf<typeof CsPost>>();
    }
  });

  it("Client<typeof Row, typeof Table> over a generated @db.view.writable view: reads by the view, writes by its table", () => {
    if (never()) {
      expectTypeOf<typeof CsPostRow>().toMatchTypeOf<AtscriptClientShape>();
      const posts = new Client<typeof CsPostRow, typeof CsPost>("/api/posts");
      // reads: the view's rows — its join column and host field included
      const rows = posts.query({ controls: { $select: ["title", "authorName", "unread"] } });
      expectTypeOf<Awaited<typeof rows>[number]["authorName"]>().toEqualTypeOf<
        string | undefined
      >();
      expectTypeOf<Awaited<typeof rows>[number]["unread"]>().toEqualTypeOf<number | undefined>();
      // the relations the view inherits from the table
      void posts.query({ controls: { $with: [{ name: "author" }] } });
      const inserted = posts.insert(
        { title: "t", tags: [], views: 0, authorId: 1 } as InsertOf<typeof CsPost>,
        { returning: true },
      );
      expectTypeOf<NonNullable<Awaited<typeof inserted>["row"]>>().toHaveProperty("authorName");
      // writes: the table's columns
      void posts.update({ id: 1, title: "renamed", views: { $inc: 1 } });
      void posts.replace({} as CsPost);
      void posts.remove(1);
      // @ts-expect-error — the view's own (read-only) field is no column of the table
      void posts.update({ id: 1, authorName: "x" });
      // @ts-expect-error — nor its host-computed field
      void posts.insert({ title: "t", tags: [], views: 0, authorId: 1, unread: 1 });
    }
  });

  it("Client<typeof Row> over a generated @db.view.writable view writes its table by default (WriteOf, since 0.1.207)", () => {
    expectTypeOf<WriteOf<typeof CsPostRow>>().toEqualTypeOf<typeof CsPost>();
    expectTypeOf<WriteOf<typeof CsPost>>().toEqualTypeOf<typeof CsPost>();
    expectTypeOf<WriteOf<typeof CsFeatured>>().toEqualTypeOf<typeof CsFeatured>();
    // the client the test above types with an explicit W
    expectTypeOf<Client<typeof CsPostRow>>().toEqualTypeOf<
      Client<typeof CsPostRow, typeof CsPost>
    >();
    expectTypeOf<ClientLike<typeof CsPostRow>>().toEqualTypeOf<
      ClientLike<typeof CsPostRow, typeof CsPost>
    >();
    if (never()) {
      // an explicit W still wins
      const viewWrites = new Client<typeof CsPostRow, typeof CsPostRow>("/api/posts");
      void viewWrites.update({ id: 1, authorName: "x" });
    }
  });
});
