import { describe, it, expect, beforeAll, beforeEach } from "vite-plus/test";

import { DbError, constraintViolation } from "../db-error";
import { NativeIntegrity } from "../strategies/integrity";
import {
  ApplicationCascadeIntegrity,
  ApplicationIntegrity,
} from "../strategies/application-integrity";
import { DbSpace } from "../table/db-space";
import type { TCascadeTarget } from "../types";
import { prepareFixtures, MockAdapter, matchesFilter } from "./test-utils";

// The third integrity mode: the database checks the foreign keys
// (`enforcesForeignKeyExistence()`), the generic layer runs the onDelete
// actions (`supportsNativeForeignKeys()` false) — SQL Server's.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = {
    ...(await import("./fixtures/rel-author.as")),
    ...(await import("./fixtures/test-relations.as")),
    ...(await import("./fixtures/rel-comment.as")),
    ...(await import("./fixtures/restrict-user.as")),
    ...(await import("./fixtures/restrict-project.as")),
    ...(await import("./fixtures/restrict-category.as")),
    ...(await import("./fixtures/fk-writes.as")),
    ...(await import("./fixtures/refusing-keys.as")),
    ...(await import("./fixtures/cascade-tree.as")),
  };
});

let store: Map<string, Array<Record<string, unknown>>>;

beforeEach(() => {
  store = new Map();
});

/**
 * A space of mock adapters; `existence`: the database checks the references.
 * Each adapter records its `withTransaction` calls as `"withTransaction"`.
 */
function space(existence = true, configure?: (adapter: MockAdapter) => void): DbSpace {
  return new DbSpace(() => {
    const adapter = new MockAdapter();
    adapter.store = store;
    if (existence) adapter.enforcesForeignKeyExistence = () => true;
    const withTransaction = adapter.withTransaction.bind(adapter);
    adapter.withTransaction = (fn, opts) => {
      adapter.calls.push({ method: "withTransaction", args: [] });
      return withTransaction(fn, opts);
    };
    configure?.(adapter);
    return adapter;
  });
}

/** The adapter methods `table`'s adapter was called with, in order. */
const methods = (table: { dbAdapter: unknown }) =>
  (table.dbAdapter as MockAdapter).calls.map((c) => c.method);

/** The integrity strategy of the `Post` table of `s`. */
const integrityOf = (s: DbSpace) => (s.getTable(fx.Post) as any)._integrity;

/** A cascade resolver answering one target per `onDelete` action (`undefined`: none). */
const resolverOf =
  (...actions: Array<string | undefined>) =>
  () =>
    actions.map((onDelete) => ({ fk: { onDelete } }) as unknown as TCascadeTarget);

/** `remove`, refused as SQL Server's 547 refuses a delete while a row of `by` references user 1. */
const refusedWhileReferenced =
  <A extends unknown[], R>(remove: (...args: A) => Promise<R>, by = "categories") =>
  async (...args: A): Promise<R> => {
    if (store.get(by)!.some((c) => c.ownerId === 1)) {
      throw constraintViolation(
        "FK_VIOLATION",
        { referencedBy: by },
        "The DELETE statement conflicted with the REFERENCE constraint",
      );
    }
    return remove(...args);
  };

function seedBlog() {
  store.set("authors", [{ id: 1, name: "Alice", createdAt: 1000 }]);
  store.set("posts", [
    { id: 10, title: "Post A", authorId: 1, status: "published", createdAt: 1000 },
  ]);
}

function seedUsers() {
  store.set("users", [
    { id: 1, name: "Alice" },
    { id: 2, name: "Bob" },
  ]);
  store.set("projects", [
    { id: 10, title: "Project A", ownerId: 1 },
    { id: 30, title: "Project C", ownerId: 2 },
  ]);
  store.set("categories", [{ id: 100, label: "Cat X", ownerId: 1 }]);
}

describe("the integrity mode follows the adapter", () => {
  it("native keys, keys the database checks, or neither", () => {
    expect(integrityOf(space(false))).toBeInstanceOf(ApplicationIntegrity);
    expect(integrityOf(space(false))).not.toBeInstanceOf(ApplicationCascadeIntegrity);
    expect(integrityOf(space(true))).toBeInstanceOf(ApplicationCascadeIntegrity);
    expect(
      integrityOf(space(false, (a) => (a.supportsNativeForeignKeys = () => true))),
    ).toBeInstanceOf(NativeIntegrity);
  });

  it("enforcesForeignKeyExistence() defaults to supportsNativeForeignKeys()", () => {
    const adapter = new MockAdapter();
    expect(adapter.enforcesForeignKeyExistence()).toBe(false);
    adapter.supportsNativeForeignKeys = () => true;
    expect(adapter.enforcesForeignKeyExistence()).toBe(true);
  });
});

describe("writes: the database checks the references", () => {
  it("no look-up before a write; a one-row write runs as a single statement", async () => {
    const s = space();
    const authors = s.getTable(fx.Author);
    const posts = s.getTable(fx.Post);
    seedBlog();
    await posts.insertOne({ title: "Orphan", authorId: 999 });
    expect(methods(authors)).toEqual([]);
    expect(methods(posts)).toEqual(["insertMany"]);
  });

  it("the application mode reads the parent first, in a transaction", async () => {
    const s = space(false);
    const authors = s.getTable(fx.Author);
    const posts = s.getTable(fx.Post);
    seedBlog();
    await posts.insertOne({ title: "Good", authorId: 1 });
    expect(methods(authors)).toContain("count");
    expect(methods(posts)).toEqual(["withTransaction", "insertMany"]);
  });

  it("a batch and a field operation on a key reach the database without a look-up", async () => {
    const s = space();
    const authors = s.getTable(fx.Author);
    const posts = s.getTable(fx.Post);
    const comments = s.getTable(fx.Comment);
    seedBlog();
    await expect(
      comments.insertMany([
        { body: "a", postId: 10, authorId: 1 },
        { body: "b", postId: 10, authorId: 1 },
      ]),
    ).resolves.toMatchObject({ insertedCount: 2 });
    await expect(posts.updateOne({ id: 10, authorId: { $mul: 3 } } as any)).resolves.toMatchObject({
      matchedCount: 1,
    });
    expect(methods(authors)).toEqual([]);
  });

  it("the database's FK_VIOLATION reaches the caller as it is", async () => {
    const s = space(true, (a) => {
      a.insertMany = async () => {
        throw constraintViolation(
          "FK_VIOLATION",
          { columns: ["authorId"] },
          "The INSERT statement conflicted with the FOREIGN KEY constraint",
        );
      };
    });
    s.getTable(fx.Author);
    const posts = s.getTable(fx.Post);
    seedBlog();
    const error = (await posts
      .insertOne({ title: "Orphan", authorId: 999 })
      .catch((e: unknown) => e)) as DbError;
    expect(error).toBeInstanceOf(DbError);
    expect(error.code).toBe("FK_VIOLATION");
    expect(error.errors[0]).toMatchObject({ path: "authorId", code: "FK_MISSING" });
  });
});

/** The `CONFLICT` entry of the core's restrict count: user 1's category. */
const restrictedByCategory = expect.objectContaining({
  path: "users",
  code: "FK_RESTRICT",
  params: { table: "users", referencedBy: "categories", fields: ["ownerId"] },
});

describe("deletes: the database refuses restrict, the core cascades", () => {
  it("a cascade and a restrict child: the restrict count refuses the delete before any cascade", async () => {
    const s = space();
    const users = s.getTable(fx.User);
    const projects = s.getTable(fx.Project);
    const categories = s.getTable(fx.Category);
    seedUsers();
    for (const remove of [() => users.deleteOne(1), () => users.deleteMany({ id: 1 })]) {
      const error = (await remove().catch((e: unknown) => e)) as DbError;
      expect(error).toBeInstanceOf(DbError);
      expect(error.code).toBe("CONFLICT");
      expect(error.errors).toEqual([restrictedByCategory]);
    }
    expect(methods(categories)).toEqual(["count", "count"]);
    expect(methods(projects)).toEqual([]);
    expect(methods(users)).not.toContain("deleteOne");
    expect(methods(users)).not.toContain("deleteMany");
    expect(store.get("projects")!.map((p) => p.id)).toEqual([10, 30]);
    expect(store.get("users")!.map((u) => u.id)).toEqual([1, 2]);
  });

  it("inside a caller's transaction that goes on after the refusal, nothing is deleted", async () => {
    const s = space();
    const users = s.getTable(fx.User);
    s.getTable(fx.Project);
    s.getTable(fx.Category);
    seedUsers();
    // The mock undoes nothing, as a joined transaction the caller commits:
    // were the cascade run before the database's refusal, its deletes would stay.
    const adapter = users.dbAdapter as MockAdapter;
    adapter.deleteOne = refusedWhileReferenced(adapter.deleteOne.bind(adapter));
    adapter.deleteMany = refusedWhileReferenced(adapter.deleteMany.bind(adapter));
    const errors: unknown[] = [];
    await adapter.withTransaction(async () => {
      await users.deleteOne(1).catch((e: unknown) => errors.push(e));
      await users.deleteMany({ id: 1 }).catch((e: unknown) => errors.push(e));
    });
    expect(errors).toHaveLength(2);
    for (const error of errors as DbError[]) {
      expect(error.code).toBe("CONFLICT");
      expect(error.errors).toEqual([restrictedByCategory]);
    }
    expect(store.get("projects")!.map((p) => p.id)).toEqual([10, 30]);
    expect(store.get("users")!.map((u) => u.id)).toEqual([1, 2]);
  });

  it("no restrict child: the restrict count finds none, the cascade children go first", async () => {
    const s = space();
    const users = s.getTable(fx.User);
    const projects = s.getTable(fx.Project);
    const categories = s.getTable(fx.Category);
    seedUsers();
    await users.deleteOne(2);
    expect(methods(categories)).toEqual(["count"]);
    expect(methods(projects)).toContain("deleteMany");
    expect(store.get("projects")!.map((p) => p.id)).toEqual([10]);
    expect(store.get("users")!.map((u) => u.id)).toEqual([1]);
  });

  it("the database's refusal of a referenced row is CONFLICT / FK_RESTRICT, as with native keys", async () => {
    // users referenced only by restrict keys (no projects table): one DELETE, refused
    const s = space();
    const users = s.getTable(fx.User);
    s.getTable(fx.Category);
    seedUsers();
    const adapter = users.dbAdapter as MockAdapter;
    adapter.deleteOne = refusedWhileReferenced(adapter.deleteOne.bind(adapter));
    adapter.deleteMany = refusedWhileReferenced(adapter.deleteMany.bind(adapter));
    for (const remove of [() => users.deleteOne(1), () => users.deleteMany({ id: 1 })]) {
      const error = (await remove().catch((e: unknown) => e)) as DbError;
      expect(error).toBeInstanceOf(DbError);
      expect(error.code).toBe("CONFLICT");
      expect(error.errors).toEqual([
        expect.objectContaining({
          path: "users",
          code: "FK_RESTRICT",
          params: { table: "users", referencedBy: "categories" },
        }),
      ]);
    }
  });

  it("setNull and setDefault run in the core, with no pre-check", async () => {
    const s = space();
    const users = s.getTable(fx.FwUser);
    s.getTable(fx.FwDoc);
    const tickets = s.getTable(fx.FwTicket);
    store.set("fw_users", [{ id: 1 }, { id: 2 }]);
    store.set("fw_docs", [{ id: 1, createdBy: 2 }]);
    store.set("fw_tickets", [{ id: 1, assigneeId: 2 }]);
    await users.deleteOne(2);
    expect(store.get("fw_docs")).toEqual([{ id: 1, createdBy: null }]);
    expect(store.get("fw_tickets")).toEqual([{ id: 1, assigneeId: 1 }]);
    expect(methods(tickets)).not.toContain("count");
  });

  it("a set-default naming the deleted row is refused before any write, as in the application mode", async () => {
    const s = space();
    const users = s.getTable(fx.FwUser);
    s.getTable(fx.FwDoc);
    const tickets = s.getTable(fx.FwTicket);
    store.set("fw_users", [{ id: 1 }, { id: 2 }]);
    store.set("fw_docs", [{ id: 1, createdBy: 1 }]);
    store.set("fw_tickets", [{ id: 1, assigneeId: 1 }]);
    const error = (await users.deleteOne(1).catch((e: unknown) => e)) as DbError;
    expect(error).toBeInstanceOf(DbError);
    expect(error.code).toBe("CONFLICT");
    expect(error.errors).toEqual([
      expect.objectContaining({
        code: "FK_RESTRICT",
        params: expect.objectContaining({ referencedBy: "fw_tickets" }),
      }),
    ]);
    expect(methods(tickets)).toEqual(["count"]);
    expect(store.get("fw_docs")).toEqual([{ id: 1, createdBy: 1 }]);
    expect(store.get("fw_users")).toHaveLength(2);
  });

  it("needsCascade: only an action the core runs needs the pass", () => {
    const integrity = new ApplicationCascadeIntegrity();
    expect(integrity.needsCascade(undefined, "t")).toBe(false);
    expect(integrity.needsCascade(resolverOf(), "t")).toBe(false);
    expect(integrity.needsCascade(resolverOf("restrict", "noAction", undefined), "t")).toBe(false);
    expect(integrity.needsCascade(resolverOf("restrict", "cascade"), "t")).toBe(true);
    expect(integrity.needsCascade(resolverOf("setNull"), "t")).toBe(true);
    expect(integrity.needsCascade(resolverOf("setDefault"), "t")).toBe(true);
    // the application mode runs a pass for restrict too, none for a key without an action
    expect(new ApplicationIntegrity().needsCascade(resolverOf("restrict"), "t")).toBe(true);
    expect(new ApplicationIntegrity().needsCascade(resolverOf(undefined), "t")).toBe(false);
  });

  it("a delete with only restrict references runs one statement, outside a transaction", async () => {
    for (const existence of [true, false]) {
      const s = space(existence);
      const users = s.getTable(fx.User);
      const categories = s.getTable(fx.Category);
      store.set("users", [{ id: 2, name: "Bob" }]);
      store.set("categories", []);
      await users.deleteOne(2);
      expect(methods(users)).toEqual(
        existence ? ["deleteOne"] : ["withTransaction", "findMany", "deleteOne"],
      );
      expect(methods(categories)).toEqual(existence ? [] : ["count"]);
    }
  });
});

/** The `CONFLICT` entry of the core's count of the children `table` refuses the delete for. */
const refusedBy = (referencedBy: string, fields = ["ownerId"], table = "users") =>
  expect.objectContaining({
    path: table,
    code: "FK_RESTRICT",
    params: { table, referencedBy, fields },
  });

describe("deletes: every key the core does not run refuses, counted before any cascade", () => {
  // SQL Server creates every key NO ACTION: a child whose key has no action,
  // or noAction, refuses its parent's delete as a restrict one does.
  const refusing = [
    ["no action", "RrInvoice", "rr_invoices"],
    ["noAction", "RrBadge", "rr_badges"],
  ] as const;

  for (const [rule, type, name] of refusing) {
    it(`a cascade child and a child whose key has ${rule}: refused before any cascade`, async () => {
      const s = space();
      const users = s.getTable(fx.User);
      const projects = s.getTable(fx.Project);
      const children = s.getTable(fx[type]);
      seedUsers();
      store.set(name, [{ id: 1, ownerId: 1 }]);
      for (const remove of [() => users.deleteOne(1), () => users.deleteMany({ id: 1 })]) {
        const error = (await remove().catch((e: unknown) => e)) as DbError;
        expect(error).toBeInstanceOf(DbError);
        expect(error.code).toBe("CONFLICT");
        expect(error.errors).toEqual([refusedBy(name)]);
      }
      expect(methods(children)).toEqual(["count", "count"]);
      expect(methods(projects)).toEqual([]);
      expect(methods(users)).not.toContain("deleteOne");
      expect(methods(users)).not.toContain("deleteMany");
      expect(store.get("projects")!.map((p) => p.id)).toEqual([10, 30]);
      expect(store.get("users")!.map((u) => u.id)).toEqual([1, 2]);
    });

    it(`${rule}, inside a caller's transaction that goes on after the refusal: nothing is deleted`, async () => {
      const s = space();
      const users = s.getTable(fx.User);
      s.getTable(fx.Project);
      s.getTable(fx[type]);
      seedUsers();
      store.set(name, [{ id: 1, ownerId: 1 }]);
      // the mock undoes nothing, as a joined transaction the caller commits
      const adapter = users.dbAdapter as MockAdapter;
      adapter.deleteOne = refusedWhileReferenced(adapter.deleteOne.bind(adapter), name);
      adapter.deleteMany = refusedWhileReferenced(adapter.deleteMany.bind(adapter), name);
      const errors: unknown[] = [];
      await adapter.withTransaction(async () => {
        await users.deleteOne(1).catch((e: unknown) => errors.push(e));
        await users.deleteMany({ id: 1 }).catch((e: unknown) => errors.push(e));
      });
      expect(errors).toHaveLength(2);
      for (const error of errors as DbError[]) {
        expect(error.code).toBe("CONFLICT");
        expect(error.errors).toEqual([refusedBy(name)]);
      }
      expect(store.get("projects")!.map((p) => p.id)).toEqual([10, 30]);
      expect(store.get("users")!.map((u) => u.id)).toEqual([1, 2]);
    });
  }

  it("a table referenced only by such keys: one DELETE, no read, no transaction", async () => {
    for (const type of ["RrInvoice", "RrBadge"]) {
      const s = space();
      const users = s.getTable(fx.User);
      const children = s.getTable(fx[type]);
      store.set("users", [{ id: 2, name: "Bob" }]);
      await users.deleteOne(2);
      expect(methods(users)).toEqual(["deleteOne"]);
      expect(methods(children)).toEqual([]);
    }
  });

  it("a child another key of it cascades refuses nothing", async () => {
    const s = space();
    const users = s.getTable(fx.User);
    s.getTable(fx.RrMessage);
    store.set("users", [
      { id: 1, name: "Alice" },
      { id: 2, name: "Bob" },
    ]);
    store.set("rr_messages", [
      { id: 1, senderId: 1, recipientId: 1 },
      { id: 2, senderId: 2, recipientId: 1 },
    ]);
    // message 2 keeps Alice: refused, nothing written
    const error = (await users.deleteOne(1).catch((e: unknown) => e)) as DbError;
    expect(error.code).toBe("CONFLICT");
    expect(error.errors).toEqual([refusedBy("rr_messages", ["recipientId"])]);
    expect(store.get("rr_messages")).toHaveLength(2);
    // Bob's message goes with him; then Alice's own message goes with her
    await users.deleteOne(2);
    await users.deleteOne(1);
    expect(store.get("rr_messages")).toEqual([]);
    expect(store.get("users")).toEqual([]);
  });

  it("a self-reference: a row the delete removes refuses nothing", async () => {
    const s = space();
    const notes = s.getTable(fx.RrNote);
    s.getTable(fx.RrReaction);
    store.set("rr_notes", [
      { id: 1, thread: 1 },
      { id: 2, thread: 1, replyTo: 1 },
      { id: 3, thread: 2 },
      { id: 4, thread: 2, replyTo: 3 },
    ]);
    store.set("rr_reactions", [
      { id: 1, noteId: 2 },
      { id: 2, noteId: 3 },
    ]);
    // a thread with its replies: the database checks at the end of the DELETE
    await notes.deleteMany({ thread: 1 });
    expect(store.get("rr_notes")!.map((n) => n.id)).toEqual([3, 4]);
    expect(store.get("rr_reactions")!.map((r) => r.id)).toEqual([2]);
    // a note without its reply: refused before its reactions go
    const error = (await notes.deleteOne(3).catch((e: unknown) => e)) as DbError;
    expect(error.code).toBe("CONFLICT");
    expect(error.errors).toEqual([refusedBy("rr_notes", ["replyTo"], "rr_notes")]);
    expect(store.get("rr_reactions")!.map((r) => r.id)).toEqual([2]);
    expect(store.get("rr_notes")!.map((n) => n.id)).toEqual([3, 4]);
  });

  it("the application mode ignores keys without an action, as before", async () => {
    const s = space(false);
    const users = s.getTable(fx.User);
    s.getTable(fx.Project);
    const invoices = s.getTable(fx.RrInvoice);
    const badges = s.getTable(fx.RrBadge);
    seedUsers();
    store.set("rr_invoices", [{ id: 1, ownerId: 1 }]);
    store.set("rr_badges", [{ id: 1, ownerId: 1 }]);
    await users.deleteOne(1);
    expect(methods(invoices)).toEqual([]);
    expect(methods(badges)).toEqual([]);
    expect(store.get("projects")!.map((p) => p.id)).toEqual([30]);
    expect(store.get("users")!.map((u) => u.id)).toEqual([2]);
  });
});

/**
 * Makes the deletes of `tables` check their foreign keys at the end of each
 * statement, as SQL Server does: a delete that leaves a row referencing a
 * deleted one is refused (547), which the table answers as `CONFLICT` /
 * `FK_RESTRICT`.
 */
function checkedAtStatementEnd(tables: Array<ReturnType<DbSpace["getTable"]>>) {
  for (const table of tables) {
    const adapter = table.dbAdapter as MockAdapter;
    for (const method of ["deleteOne", "deleteMany"] as const) {
      const remove = adapter[method].bind(adapter);
      adapter[method] = async (filter) => {
        const gone = (store.get(table.tableName) ?? []).filter((r) => matchesFilter(r, filter));
        for (const child of tables) {
          const rows = (store.get(child.tableName) ?? []).filter((r) => !gone.includes(r));
          for (const fk of child.foreignKeys.values()) {
            if (fk.targetTable !== table.tableName) continue;
            const refers = (row: Record<string, unknown>, parent: Record<string, unknown>) =>
              fk.fields.every((f, i) => row[f] != null && row[f] === parent[fk.targetFields[i]!]);
            if (rows.some((row) => gone.some((parent) => refers(row, parent)))) {
              throw constraintViolation(
                "FK_VIOLATION",
                { referencedBy: child.tableName },
                "The DELETE statement conflicted with the REFERENCE constraint",
              );
            }
          }
        }
        return remove(filter);
      };
    }
  }
}

/**
 * Post 1; comment 2 answers comment 1 (cascade), a reaction on comment 2
 * (cascade). Comment 2 is among the rows of the delete and a reply of one of
 * them: its reactions must be gone before a statement deletes it.
 */
function seedTree() {
  store.set("ct_posts", [{ id: 1 }]);
  store.set("ct_comments", [
    { id: 1, postId: 1 },
    { id: 2, postId: 1, parentId: 1 },
  ]);
  store.set("ct_reactions", [{ id: 1, commentId: 2 }]);
}

describe("deletes: a tree in one table with other cascade children", () => {
  const orders = [
    ["CtPost", "CtComment", "CtReaction"],
    ["CtPost", "CtReaction", "CtComment"],
  ];
  for (const existence of [true, false]) {
    for (const order of orders) {
      it(`${existence ? "keys the database checks" : "the application mode"}, registered ${order.join(", ")}: the post, both comments and the reaction go`, async () => {
        const s = space(existence);
        // registered in this order: the order of the keys to a table
        const tables = order.map((name) => s.getTable(fx[name]));
        if (existence) checkedAtStatementEnd(tables);
        const posts = s.getTable(fx.CtPost);
        const comments = s.getTable(fx.CtComment);

        seedTree();
        await expect(posts.deleteOne(1)).resolves.toEqual({ deletedCount: 1 });
        expect(store.get("ct_posts")).toEqual([]);
        expect(store.get("ct_comments")).toEqual([]);
        expect(store.get("ct_reactions")).toEqual([]);

        seedTree();
        await comments.deleteMany({ postId: 1 });
        expect(store.get("ct_comments")).toEqual([]);
        expect(store.get("ct_reactions")).toEqual([]);
        expect(store.get("ct_posts")).toEqual([{ id: 1 }]);
      });
    }
  }
});
