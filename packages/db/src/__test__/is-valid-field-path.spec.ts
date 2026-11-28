import { describe, it, expect, beforeAll } from "vite-plus/test";

import { DbSpace } from "../table/db-space";
import { AtscriptDbTable } from "../table/db-table";
import { MockAdapter, prepareFixtures } from "./test-utils";

let NoDepthSource: any;
let NoDepthMiddle: any;
let NoDepthTarget: any;
let Post: any;
let Author: any;
let Comment: any;

describe("AtscriptDbReadable.isValidFieldPath", () => {
  beforeAll(async () => {
    await prepareFixtures();
    const src = await import("./fixtures/rel-no-depth-source.as");
    const mid = await import("./fixtures/rel-no-depth-middle.as");
    const tgt = await import("./fixtures/rel-no-depth-target.as");
    const post = await import("./fixtures/test-relations.as");
    const author = await import("./fixtures/rel-author.as");
    const comment = await import("./fixtures/rel-comment.as");
    NoDepthSource = src.NoDepthSource;
    NoDepthMiddle = mid.NoDepthMiddle;
    NoDepthTarget = tgt.NoDepthTarget;
    Post = post.Post;
    Author = author.Author;
    Comment = comment.Comment;
  });

  // ── The flatten stops at navigation properties (since 0.1.198) ────────────

  it("flatMap lists the nav fields, nothing below them (the target's paths are the target's)", () => {
    const db = new DbSpace(() => new MockAdapter());
    db.getTable(NoDepthMiddle);
    db.getTable(NoDepthTarget);
    const src = db.getTable(NoDepthSource);
    expect([...src.navFields]).toEqual(["middle", "target"]);
    expect([...src.flatMap.keys()].filter((p) => p.includes("."))).toEqual([]);
    expect(src.flatMap.has("target")).toBe(true);
  });

  // ── isValidFieldPath contract ─────────────────────────────────────────────

  // A path below a nav field resolves on the target table, any number of
  // hops deep (`middle.target.name`).
  it("resolves rel.to nested paths via the validator method", () => {
    const db = new DbSpace(() => new MockAdapter());
    db.getTable(NoDepthMiddle);
    db.getTable(NoDepthTarget);
    const src = db.getTable(NoDepthSource);
    expect(src.isValidFieldPath("target.id")).toBe(true);
    expect(src.isValidFieldPath("target.name")).toBe(true);
    expect(src.isValidFieldPath("target.score")).toBe(true);
    expect(src.isValidFieldPath("middle.target.name")).toBe(true);
  });

  it("answers false below a nav field when the table has no table resolver", () => {
    const src = new AtscriptDbTable(NoDepthSource, new MockAdapter());
    expect(src.isValidFieldPath("target")).toBe(true);
    expect(src.isValidFieldPath("target.name")).toBe(false);
  });

  it("rejects unknown subfields on a rel.to target — still fails loud", () => {
    const db = new DbSpace(() => new MockAdapter());
    db.getTable(NoDepthMiddle);
    db.getTable(NoDepthTarget);
    const src = db.getTable(NoDepthSource);
    expect(src.isValidFieldPath("target.nonexistent")).toBe(false);
  });

  // ── Direct flatMap paths (regression pins) ─────────────────────────────────

  it("accepts top-level fields that exist directly on the table", () => {
    const db = new DbSpace(() => new MockAdapter());
    const src = db.getTable(NoDepthSource);
    expect(src.isValidFieldPath("id")).toBe(true);
    expect(src.isValidFieldPath("title")).toBe(true);
    expect(src.isValidFieldPath("targetId")).toBe(true);
  });

  it("rejects top-level fields that don't exist", () => {
    const db = new DbSpace(() => new MockAdapter());
    const src = db.getTable(NoDepthSource);
    expect(src.isValidFieldPath("doesNotExist")).toBe(false);
  });

  it("accepts nested rel.to paths through the target table", () => {
    const db = new DbSpace(() => new MockAdapter());
    db.getTable(NoDepthTarget);
    const middle = db.getTable(NoDepthMiddle);
    expect(middle.flatMap.has("target.name")).toBe(false);
    expect(middle.isValidFieldPath("target.name")).toBe(true);
  });

  it("accepts rel.from nested paths through the target table", () => {
    const db = new DbSpace(() => new MockAdapter());
    db.getTable(Comment);
    db.getTable(Author);
    const post = db.getTable(Post);
    expect(post.flatMap.has("comments.body")).toBe(false);
    expect(post.isValidFieldPath("comments.body")).toBe(true);
  });

  // ── Negative cases ─────────────────────────────────────────────────────────

  it("rejects nested paths on non-nav fields", () => {
    const db = new DbSpace(() => new MockAdapter());
    const src = db.getTable(NoDepthSource);
    expect(src.isValidFieldPath("title.foo")).toBe(false);
  });

  it("rejects nested paths when the head segment doesn't exist at all", () => {
    const db = new DbSpace(() => new MockAdapter());
    const src = db.getTable(NoDepthSource);
    expect(src.isValidFieldPath("nonsense.foo")).toBe(false);
  });

  // ── Cycle guard ────────────────────────────────────────────────────────────
  it("a path may cross the same (self) relation more than once", async () => {
    const { RfTicket } = await import("./fixtures/rel-filter.as");
    const encryption = { defaultKeyId: "k", keys: { k: Buffer.alloc(32, 1) } };
    const db = new DbSpace(() => new MockAdapter(), { encryption } as never);
    const tickets = db.getTable(RfTicket);
    expect(tickets.isValidFieldPath("parent.parent.status")).toBe(true);
    expect(tickets.isValidFieldPath("parent.parent.parent.team.name")).toBe(true);
    expect(tickets.isValidFieldPath("issues.ticket.issues.ticket.status")).toBe(true);
    expect(tickets.isValidFieldPath("parent.parent.nope")).toBe(false);
  });

  it("does not infinite-loop on cyclic relations (Post.author → Author.posts → Post...)", () => {
    const db = new DbSpace(() => new MockAdapter());
    db.getTable(Author);
    db.getTable(Comment);
    const post = db.getTable(Post);
    // Eventually fails (no such leaf), but the test exists to prove we don't
    // blow the stack on the back-and-forth nav traversal.
    expect(post.isValidFieldPath("author.posts.author.posts.bogus")).toBe(false);
  });
});

describe("AtscriptDbReadable.relatedTable (since 0.1.134)", () => {
  beforeAll(async () => {
    await prepareFixtures();
    ({ NoDepthSource } = await import("./fixtures/rel-no-depth-source.as"));
    ({ NoDepthMiddle } = await import("./fixtures/rel-no-depth-middle.as"));
    ({ NoDepthTarget } = await import("./fixtures/rel-no-depth-target.as"));
  });

  it("returns the space's table for a navigation relation", () => {
    const db = new DbSpace(() => new MockAdapter());
    const target = db.getTable(NoDepthTarget);
    db.getTable(NoDepthMiddle);
    const src = db.getTable(NoDepthSource);
    expect(src.relatedTable("target")).toBe(target);
    expect(src.relatedTable("target")?.primaryKeys).toEqual(["id"]);
  });

  it("returns undefined for a non-relation, a dotted path or an unknown name", () => {
    const db = new DbSpace(() => new MockAdapter());
    const src = db.getTable(NoDepthSource);
    expect(src.relatedTable("title")).toBeUndefined();
    expect(src.relatedTable("middle.target")).toBeUndefined();
    expect(src.relatedTable("nope")).toBeUndefined();
  });

  it("returns undefined without a table resolver", () => {
    const src = new AtscriptDbTable(NoDepthSource, new MockAdapter());
    expect(src.relatedTable("target")).toBeUndefined();
  });
});
