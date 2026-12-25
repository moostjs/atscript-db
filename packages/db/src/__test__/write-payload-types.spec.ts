import { describe, it, expectTypeOf } from "vite-plus/test";

import { $inc, $insert, $mul, $remove } from "../ops";
import type { AtscriptDbTable } from "../table/db-table";
import type { TDbPatch } from "../patch/patch-types";
import type {
  NavPropsOf,
  TAtscriptTypeObject,
  TMetadataMap,
  TValidatorOptions,
  Validator,
} from "@atscript/typescript/utils";

import { withOptimisticRetry } from "../with-optimistic-retry";
import type { DbSpace } from "../table/db-space";
import type { DbInsert, DbPatch, DbRow, VersionKeyOf } from "../types";
import type { FwArticle, FwProject, FwTask, FwUser } from "./fixtures/fk-writes.as";
import type { UsersTable } from "./fixtures/test-table.as";

/**
 * Compile-only assertions for the write payload types. `vp lint` type-checks
 * this file; the `if (Math.random() > 2)` blocks never run.
 *
 * - An interface (or a generated class instance) has no index signature, so a
 *   payload type that intersects `Record<string, unknown>` rejects it.
 * - Patches type the field operators the runtime accepts: `$inc` / `$dec` /
 *   `$mul` on number fields, the array ops on top-level arrays, `$cas`.
 */

interface Product {
  id: number;
  name: string;
  price: number;
  stock?: number;
  tags: string[];
  note?: string;
}

/** What the generated `.d.ts` declares for a table with a version column. */
declare class VersionedProject {
  id: number;
  title: string;
  ownerId: number;
  tasks?: FwTask[];
  version: number;
  static __is_atscript_annotated_type: true;
  static type: TAtscriptTypeObject<keyof VersionedProject, VersionedProject>;
  static metadata: TMetadataMap<AtscriptMetadata>;
  static validator: (opts?: Partial<TValidatorOptions>) => Validator<typeof VersionedProject>;
  static __navProps: { tasks?: (typeof FwTask)[] };
  static __pk: number;
  static __version: "version";
}

/** What the generated `.d.ts` declares for a table with a required relation. */
declare class Book {
  id: number;
  title: string;
  authorId: number;
  author: FwUser;
  static __is_atscript_annotated_type: true;
  static type: TAtscriptTypeObject<keyof Book, Book>;
  static metadata: TMetadataMap<AtscriptMetadata>;
  static validator: (opts?: Partial<TValidatorOptions>) => Validator<typeof Book>;
  static __navProps: { author: typeof FwUser };
  static __pk: number;
}

declare const product: Product;
declare const productPatch: Pick<Product, "id"> & Partial<Product>;
declare const users: AtscriptDbTable<typeof UsersTable>;
declare const user: UsersTable;
declare const untyped: AtscriptDbTable;

describe("write payloads accept interface values", () => {
  it("DbInsert / DbPatch / DbRow take an interface-typed value", () => {
    if (Math.random() > 2) {
      const ins: DbInsert<Product> = product;
      const patch: DbPatch<Product> = product;
      const partial: DbPatch<Product> = productPatch;
      const row: DbRow<Product> = product;
      void [ins, patch, partial, row];
    }
  });

  it("a typed table takes its own generated row type", () => {
    if (Math.random() > 2) {
      void users.insertOne(user);
      void users.insertMany([user]);
      void users.updateOne(user);
      void users.replaceOne(user);
      void users.bulkReplace([user]);
    }
  });

  it("an untyped table takes any object, interfaces included", () => {
    if (Math.random() > 2) {
      void untyped.insertOne(product);
      void untyped.updateOne(product);
      void untyped.replaceOne(product);
      void untyped.updateOne({ id: 1, $cas: { version: 3 } });
    }
  });
});

describe("ids", () => {
  it("an object id takes the fields of any identification", () => {
    if (Math.random() > 2) {
      void users.findById(1);
      void users.findById({ email: "a@b.c" });
      void users.findById({ id: 1 }, { controls: { $select: ["id"] } });
      void users.deleteOne({ email: "a@b.c" });
      void untyped.findById({ any: 1 });
      // a MongoDB ObjectId
      void users.findById({ toHexString: () => "665fa0000000000000000001" });
      // @ts-expect-error unknown field
      void users.findById({ nope: 1 });
      // @ts-expect-error of another type
      void users.findById({ email: 1 });
      // @ts-expect-error no key is a boolean
      void users.findById(true);
    }
  });
});

describe("DbPatch field operators", () => {
  it("number fields take $inc / $dec / $mul", () => {
    const a: DbPatch<Product> = { id: 1, price: { $inc: 5 }, stock: { $dec: 1 } };
    const b: DbPatch<Product> = { id: 1, price: $mul(1.1), stock: $inc() };
    void [a, b];
    // @ts-expect-error a string field takes no numeric operator
    const bad: DbPatch<Product> = { id: 1, name: { $inc: 1 } };
    // @ts-expect-error an unknown operator
    const bad2: DbPatch<Product> = { id: 1, price: { $pow: 2 } };
    void [bad, bad2];
  });

  it("top-level arrays take the array patch operators", () => {
    const a: DbPatch<Product> = { id: 1, tags: { $insert: ["new"] } };
    const b: DbPatch<Product> = { id: 1, tags: $remove(["old"]) };
    const c: DbPatch<Product> = { id: 1, tags: $insert(["x"]) };
    const d: DbPatch<Product> = { id: 1, tags: ["whole"] };
    void [a, b, c, d];
    // @ts-expect-error wrong element type
    const bad: DbPatch<Product> = { id: 1, tags: { $insert: [1] } };
    void bad;
  });

  it("$cas is accepted on patches and full rows, not on inserts", () => {
    const p: DbPatch<Product> = { id: 1, price: 2, $cas: { version: 4 } };
    void p;
    if (Math.random() > 2) {
      const r: DbRow<Product> = { ...product, $cas: { version: 4 } };
      void r;
    }
    // @ts-expect-error $cas has no meaning on insert
    const bad: DbInsert<Product> = { id: 1, $cas: { version: 4 } };
    // @ts-expect-error field operators have no meaning on insert
    const bad2: DbInsert<Product> = { id: 1, price: { $inc: 1 } };
    void [bad, bad2];
  });

  it("a typed table's updateOne takes operators, insertOne does not", () => {
    if (Math.random() > 2) {
      void users.updateOne({ id: 1, createdAt: { $inc: 1 } });
      // @ts-expect-error field operators have no meaning on insert
      void users.insertOne({ email: "a@b.c", createdAt: { $inc: 1 } });
      // @ts-expect-error unknown field on a typed table
      void users.updateOne({ id: 1, nope: 1 });
    }
  });

  it("DbPatch keeps every key optional and null on optional columns", () => {
    expectTypeOf<{ id: 1 }>().toMatchTypeOf<DbPatch<Product>>();
    expectTypeOf<{ id: 1; note: null }>().toMatchTypeOf<DbPatch<Product>>();
    expectTypeOf<{ id: 1; name: null }>().not.toMatchTypeOf<DbPatch<Product>>();
  });
});

describe("nested objects, replaceMany and withOptimisticRetry", () => {
  interface Shop {
    id: number;
    address?: { city: string; zip: string; hits: number; tags: string[]; geo?: { lat: number } };
    opened?: Date;
  }
  const never = Math.random() > 2;

  // Which objects are `@db.patch.strategy 'merge'` is not in the types: the validator refuses a
  // partial object elsewhere.
  it("a patch takes a part of a nested object, and operators inside it", () => {
    const a: DbPatch<Shop> = { id: 1, address: { city: "c" } };
    const b: DbPatch<Shop> = {
      id: 1,
      address: { hits: $inc(), tags: { $insert: ["x"] }, geo: { lat: { $mul: 2 } } },
    };
    const c: DbPatch<Shop> = { id: 1, address: { geo: null } };
    void [a, b, c];
    // @ts-expect-error unknown field
    const bad: DbPatch<Shop> = { id: 1, address: { nope: 1 } };
    // @ts-expect-error wrong type
    const bad2: DbPatch<Shop> = { id: 1, address: { city: 1 } };
    // @ts-expect-error a string takes no numeric operator
    const bad3: DbPatch<Shop> = { id: 1, address: { city: { $inc: 1 } } };
    // @ts-expect-error a Date is one value
    const bad4: DbPatch<Shop> = { id: 1, opened: {} };
    void [bad, bad2, bad3, bad4];
  });

  it("replaceMany takes a row without its key", () => {
    if (!never) return;
    void users.replaceMany({ name: "a" }, { email: "a@b.c", name: "b", createdAt: 1 });
    // @ts-expect-error unknown field
    void users.replaceMany({ name: "a" }, { nope: 1 });
    // @ts-expect-error wrong type
    void users.replaceMany({ name: "a" }, { email: 1 });
  });

  it("withOptimisticRetry passes the mutator a row of its table", () => {
    if (!never) return;
    void withOptimisticRetry(users, { id: 1 }, (row) => {
      expectTypeOf(row.email).toEqualTypeOf<string>();
      // @ts-expect-error unknown field
      void row.nope;
      return { name: row.email, createdAt: $inc() };
    });
    void withOptimisticRetry<UsersTable>(users, { id: 1 }, (row) => ({ name: row.email }));
    void withOptimisticRetry(untyped, { id: 1 }, (row) => ({ a: row.b }));
    void withOptimisticRetry(untyped, { id: 1 }, (row: { hits: number }) => ({ a: row.hits }));
    void withOptimisticRetry<{ hits: number }>(untyped, { id: 1 }, (row) => ({ hits: row.hits }));
    void withOptimisticRetry(users, { id: 1 }, async () => undefined, { maxAttempts: 2 });
  });
});

describe("patches of decimal / long fields (since 0.1.213)", () => {
  interface Priced {
    id: number;
    price: decimal;
    big: long;
    totals: decimal[];
    ids: long[];
    parts: { amount: decimal; count: long };
    lines: { sku: string; qty: number }[];
  }

  it("a decimal / long value is whole: a string, never an object", () => {
    const a: TDbPatch<Priced> = { price: "12.50", big: "9007199254740993" };
    const b: DbPatch<Priced> = { id: 1, price: "12.50", big: "1" };
    void [a, b];
    // @ts-expect-error an object is no decimal
    const bad: TDbPatch<Priced> = { price: {} };
    // @ts-expect-error an object is no long
    const bad2: TDbPatch<Priced> = { big: { length: 2 } };
    void [bad, bad2];
    expectTypeOf<TDbPatch<Priced>["price"]>().toEqualTypeOf<decimal | undefined>();
    expectTypeOf<TDbPatch<Priced>["big"]>().toEqualTypeOf<long | undefined>();
  });

  it("$remove / $update items of a decimal[] / long[] are values, never objects", () => {
    const a: TDbPatch<Priced> = { totals: { $remove: ["1.5"] }, ids: { $update: ["7"] } };
    const b: DbPatch<Priced> = { id: 1, totals: { $remove: ["1.5"] }, ids: { $remove: ["7"] } };
    void [a, b];
    // @ts-expect-error an object is no decimal element
    const bad: TDbPatch<Priced> = { totals: { $remove: [{}] } };
    // @ts-expect-error an object is no long element
    const bad2: DbPatch<Priced> = { id: 1, ids: { $remove: [{}] } };
    void [bad, bad2];
  });

  it("an object field / element still takes a partial object", () => {
    const a: TDbPatch<Priced> = { parts: { amount: "3" }, lines: { $update: [{ sku: "a" }] } };
    const b: DbPatch<Priced> = { id: 1, lines: { $remove: [{ sku: "a" }] } };
    void [a, b];
  });
});

describe("rows given through a navigation property", () => {
  const db = undefined as unknown as DbSpace;
  const project = undefined as unknown as typeof FwProject;
  const task = undefined as unknown as typeof FwTask;
  const article = undefined as unknown as typeof FwArticle;
  const versioned = undefined as unknown as typeof VersionedProject;
  const book = undefined as unknown as typeof Book;
  const never = Math.random() > 2;

  it("an insert takes the insert payload of the related table, at every depth", () => {
    if (!never) return;
    const projects = db.getTable(project);
    void projects.insertOne({ title: "p", ownerId: 1, tasks: [{ title: "t" }] });
    void projects.insertMany([{ title: "p", owner: { name: "o" }, tasks: [] }]);
    void projects.insertOne({
      title: "p",
      tasks: [{ title: "t", project: { title: "p2", tasks: [{ title: "t2" }] } }],
    });
    void db.getTable(article).insertOne({ tags: [{ name: "new" }, { id: 1 }] });
    void projects.insertOne({ title: "p", owner: null, tasks: null });
    // whole generated rows fit
    void projects.insertOne(undefined as unknown as FwProject);

    // @ts-expect-error unknown key in a nested row
    void projects.insertOne({ title: "p", tasks: [{ title: "t", nope: 1 }] });
    // @ts-expect-error wrong type in a nested row
    void projects.insertOne({ title: "p", tasks: [{ title: 1 }] });
    // @ts-expect-error wrong type two levels down
    void projects.insertOne({ title: "p", tasks: [{ project: { title: 1 } }] });
    // @ts-expect-error a list relation takes a list
    void projects.insertOne({ title: "p", tasks: { title: "t" } });
    // @ts-expect-error a single relation takes one row
    void projects.insertOne({ title: "p", owner: [{ name: "o" }] });
    // @ts-expect-error no operators on an insert, nested rows included
    void projects.insertOne({ title: "p", tasks: [{ id: { $inc: 1 } }] });
    // @ts-expect-error a relation of a task, not of a project
    void projects.insertOne({ title: "p", reviewer: { name: "r" } });
  });

  it("a replace too, while its own required columns stay required", () => {
    if (!never) return;
    const projects = db.getTable(project);
    void projects.replaceOne({ id: 1, title: "p", ownerId: 1, tasks: [{ title: "t" }] });
    void projects.bulkReplace([{ id: 1, title: "p", ownerId: 1, tasks: [{ id: 2, title: "t" }] }]);
    void db.getTable(task).replaceOne({ id: 1, title: "t", projectId: 1, project: { title: "p" } });
    // a replace leaves the relations it does not name as they are, required ones too
    const books = db.getTable(book);
    void books.replaceOne({ id: 1, title: "b", authorId: 1 });
    void books.bulkReplace([{ id: 1, title: "b", authorId: 1, author: { name: "a" } }]);
    // @ts-expect-error a column stays required
    void books.replaceOne({ id: 1, title: "b" });
    // @ts-expect-error unknown field
    void books.replaceOne({ id: 1, title: "b", authorId: 1, nope: 1 });

    // @ts-expect-error `title` is missing
    void projects.replaceOne({ id: 1, ownerId: 1, tasks: [{ title: "t" }] });
    // @ts-expect-error unknown key in a nested row
    void projects.replaceOne({ id: 1, title: "p", ownerId: 1, tasks: [{ nope: 1 }] });
    // @ts-expect-error wrong type in a nested row
    void projects.replaceOne({ id: 1, title: "p", ownerId: 1, owner: { name: 1 } });
  });

  it("the operators of a list relation in a patch take it too", () => {
    if (!never) return;
    const projects = db.getTable(project);
    void projects.updateOne({
      id: 1,
      tasks: {
        $insert: [{ title: "t" }],
        $upsert: [{ id: 2, title: "t" }, { title: "new" }],
        $update: [{ id: 3, title: "t" }],
        $remove: [{ id: 4 }],
      },
    });
    void projects.bulkUpdate([{ id: 1, tasks: { $replace: [{ title: "t" }] } }]);
    void projects.updateOne({ id: 1, owner: { name: "o" } });
    void projects.updateOne(undefined as unknown as FwProject);

    // @ts-expect-error unknown key in an inserted row
    void projects.updateOne({ id: 1, tasks: { $insert: [{ nope: 1 }] } });
    // @ts-expect-error wrong type in an upserted row
    void projects.updateOne({ id: 1, tasks: { $upsert: [{ title: 1 }] } });
    // @ts-expect-error an unknown operator
    void projects.updateOne({ id: 1, tasks: { $append: [{ title: "t" }] } });
    // @ts-expect-error a single relation takes no operators
    void projects.updateOne({ id: 1, owner: { $insert: [{ name: "o" }] } });
  });

  it("a single relation in a patch takes the operators of its table's patch", () => {
    if (!never) return;
    const tasks = db.getTable(task);
    void tasks.updateOne({ id: 1, project: { id: 2, tasks: { $insert: [{ title: "New" }] } } });
    void tasks.updateOne({ id: 1, project: { title: "p", owner: { name: "o" } } });
    void tasks.bulkUpdate([{ id: 1, project: { tasks: { $remove: [{ id: 2 }] } } }]);

    // @ts-expect-error unknown key in an inserted row
    void tasks.updateOne({ id: 1, project: { tasks: { $insert: [{ nope: 1 }] } } });
    // @ts-expect-error an unknown operator
    void tasks.updateOne({ id: 1, project: { tasks: { $append: [{ title: "t" }] } } });
    // @ts-expect-error unknown field
    void tasks.updateOne({ id: 1, project: { nope: 1 } });
    // @ts-expect-error the version is checked at the root only
    void tasks.updateOne({ id: 1, project: { title: "p", $cas: { version: 1 } } });
    // @ts-expect-error no operators on an insert
    void tasks.insertOne({ title: "t", project: { tasks: { $insert: [{ title: "New" }] } } });
  });

  it("a plain nested object keeps its own checks", () => {
    interface Shop {
      id: number;
      address: { city: string; zip: string };
    }
    const ok: DbInsert<Shop> = { address: { city: "c", zip: "z" } };
    // @ts-expect-error `zip` is missing
    const bad: DbInsert<Shop> = { address: { city: "c" } };
    // @ts-expect-error without the navigation map a relation takes full rows
    const noNav: DbInsert<FwProject> = { tasks: [{ title: "t" }] };
    const nav: DbInsert<FwProject, NavPropsOf<typeof FwProject>> = { tasks: [{ title: "t" }] };
    void [ok, bad, noNav, nav];
  });

  it("only a replace may leave the version column out, and only that column", () => {
    expectTypeOf<VersionKeyOf<typeof VersionedProject>>().toEqualTypeOf<"version">();
    expectTypeOf<VersionKeyOf<typeof FwProject>>().toEqualTypeOf<never>();
    expectTypeOf<VersionKeyOf<any>>().toEqualTypeOf<never>();
    if (!never) return;
    const table = db.getTable(versioned);
    void table.replaceOne({ id: 1, title: "p", ownerId: 1 });
    void table.replaceOne({ id: 1, title: "p", ownerId: 1, version: 3 });
    void table.replaceOne({ id: 1, title: "p", ownerId: 1, $cas: { version: 3 } });
    void table.replaceOne({ id: 1, title: "p", ownerId: 1, tasks: [{ title: "t" }] });
    void table.bulkReplace([undefined as unknown as VersionedProject]);
    // @ts-expect-error wrong type of the version
    void table.replaceOne({ id: 1, title: "p", ownerId: 1, version: "3" });
    // @ts-expect-error `title` is missing
    void table.replaceOne({ id: 1, ownerId: 1 });
    // @ts-expect-error a row type alone does not name its version column
    const row: DbRow<VersionedProject> = { id: 1, title: "p", ownerId: 1 };
    void row;
  });

  it("an untyped table takes nested objects of any shape", () => {
    if (!never) return;
    void untyped.insertOne({ a: 1, items: [{ b: 2 }] });
    void untyped.replaceOne({ a: 1, items: [{ b: 2 }] });
  });
});
