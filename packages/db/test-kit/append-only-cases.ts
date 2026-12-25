import { describe, expect, it } from "vite-plus/test";

/**
 * The shared contract of a `@db.table.appendOnly` table on every adapter:
 * rows are inserted — alone, with their parent, with rows below them — and
 * read; every write that would change or remove one is refused with
 * `INSERT_ONLY` before anything is written.
 *
 * Fixture: each package's `fixtures/append-only.as`.
 */
export interface TAppendOnlyTables {
  accounts: any;
  entries: any;
  lines: any;
  tags: any;
  links: any;
}

const entry = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  code: `E${id}`,
  accountId: 1,
  amount: id * 10,
  ...over,
});

async function refusal(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    const { code, message, errors } = error as { code: string; message: string; errors: any[] };
    if (!code) throw error;
    return { code, message, path: errors?.[0]?.path };
  }
  return undefined;
}

type TCase = [name: string, run: (t: TAppendOnlyTables) => Promise<unknown>, reason: string];

/** Writes to the table itself. */
const OWN: TCase[] = [
  ["updateOne", (t) => t.entries.updateOne({ id: 1, note: "x" }), "not updated"],
  ["bulkUpdate", (t) => t.entries.bulkUpdate([{ id: 1, note: "x" }]), "not updated"],
  ["updateMany", (t) => t.entries.updateMany({ accountId: 1 }, { note: "x" }), "not updated"],
  [
    "a field operator",
    (t) => t.entries.updateOne({ id: 1, amount: { $inc: 1 } } as never),
    "not updated",
  ],
  ["replaceOne", (t) => t.entries.replaceOne(entry(1, { state: "x" })), "not updated"],
  ["bulkReplace", (t) => t.entries.bulkReplace([entry(1, { state: "x" })]), "not updated"],
  ["replaceMany", (t) => t.entries.replaceMany({ id: 1 }, entry(1)), "not updated"],
  ["touchMany", (t) => t.entries.touchMany([{ id: 1 }]), "not updated"],
  ["deleteOne", (t) => t.entries.deleteOne(1), "not deleted"],
  ["deleteMany", (t) => t.entries.deleteMany({ id: 1 }), "not deleted"],
  [
    "a bounded deleteMany",
    (t) => t.entries.deleteMany({ accountId: 1 }, { limit: 1 }),
    "not deleted",
  ],
];

/** Nested writes that would change or remove its rows, with the relation the error names. */
const NESTED: Array<[...TCase, path: string]> = [
  [
    "a parent's replace that lists its rows",
    (t) => t.accounts.replaceOne({ id: 1, name: "new", entries: [entry(1, { state: "x" })] }),
    "nested write",
    "entries",
  ],
  [
    "a parent's replace that empties its rows",
    (t) => t.accounts.replaceOne({ id: 1, name: "new", entries: [] }),
    "nested write",
    "entries",
  ],
  ...(["$update", "$upsert", "$remove", "$replace"] as const).map((op): [...TCase, string] => [
    `a parent's ${op} of a row`,
    (t) => t.accounts.updateOne({ id: 1, name: "new", entries: { [op]: [entry(1)] } }),
    "nested write",
    "entries",
  ]),
  [
    "a child's patch of its parent row",
    (t) => t.lines.updateOne({ id: 1, text: "new", entry: { note: "x" } }),
    "nested write",
    "entry",
  ],
  [
    "a replace that empties the links",
    (t) => t.accounts.replaceOne({ id: 1, name: "new", tags: [] }),
    "nested write",
    "tags",
  ],
  [
    "a patch that removes a link",
    (t) => t.accounts.updateOne({ id: 1, name: "new", tags: { $remove: [{ id: 1 }] } }),
    "nested write",
    "tags",
  ],
];

/** Every case over the empty tables of a synced space, in order. */
export function defineAppendOnlyCases(tables: () => TAppendOnlyTables): void {
  const all = async () => {
    const t = tables();
    return Promise.all(
      [t.accounts, t.entries, t.lines, t.tags].map((table) =>
        table.findMany({ filter: {}, controls: { $sort: { id: 1 } } }),
      ),
    );
  };

  it("is known by `table.appendOnly`", () => {
    expect(tables().entries.appendOnly).toBe(true);
    expect(tables().accounts.appendOnly).toBe(false);
  });

  describe("allowed", () => {
    it("inserts a parent with rows, their children and links", async () => {
      const t = tables();
      await t.tags.insertMany([
        { id: 1, name: "t" },
        { id: 2, name: "u" },
      ]);
      await t.accounts.insertOne({
        id: 1,
        name: "a",
        entries: [entry(1, { accountId: undefined, lines: [{ id: 1, text: "l" }] })],
        tags: [{ id: 1 }],
      });
      expect(await t.entries.findById(1)).toMatchObject({ accountId: 1, state: "open" });
      expect(await t.lines.findById(1)).toMatchObject({ entryId: 1 });
      expect(await t.links.count({ filter: {} })).toBe(1);
    });

    it("inserts one with its new parent, and through a parent's `$insert`", async () => {
      const t = tables();
      await t.entries.insertOne({
        ...entry(2, { accountId: undefined }),
        account: { id: 2, name: "b" },
      });
      await t.accounts.updateOne({ id: 1, name: "aa", entries: { $insert: [entry(3)] } });
      await t.accounts.updateOne({ id: 1, tags: { $insert: [{ id: 2 }] } });
      expect(await t.entries.count({ filter: { accountId: 1 } })).toBe(2);
      expect(await t.links.count({ filter: {} })).toBe(2);
    });

    it("reads an inserted row back, runs a guard and a check, in a transaction too", async () => {
      const { entries } = tables();
      const seen: string[] = [];
      const { row } = await entries.insertOne(entry(4), { returning: true });
      expect(row).toMatchObject({ id: 4, amount: 40 });
      await entries.getAdapter().withTransaction(() =>
        entries.insertMany([entry(5), entry(6)], {
          guard: async () => void seen.push("guard"),
          check: async () => void seen.push("check"),
        }),
      );
      expect(seen).toEqual(["guard", "check"]);
    });

    it("keeps its unique keys, and skips a row that exists", async () => {
      const { entries } = tables();
      await expect(entries.insertOne(entry(7, { code: "E1" }))).rejects.toMatchObject({
        code: "CONFLICT",
      });
      const skipped = await entries.insertMany([entry(1), entry(7)], { onConflict: "ignore" });
      expect(skipped.inserted).toEqual([1]);
    });

    it("blocks the delete of a row its rows refer to", async () => {
      await expect(tables().accounts.deleteOne(1)).rejects.toMatchObject({ code: "CONFLICT" });
    });
  });

  describe("refused", () => {
    it.each(OWN)("%s", async (_name, run, reason) => {
      const before = await all();
      const error = await refusal(() => run(tables()));
      expect(error).toMatchObject({ code: "INSERT_ONLY" });
      expect(error!.message).toContain('"ao_entries" is insert-only (@db.table.appendOnly)');
      expect(error!.message).toContain(reason);
      expect(error!.message).not.toContain("deleteMany");
      expect(await all()).toEqual(before);
    });

    it.each(NESTED)("%s", async (_name, run, reason, path) => {
      const before = await all();
      const links = await tables().links.count({ filter: {} });
      const error = await refusal(() => run(tables()));
      expect(error).toMatchObject({ code: "INSERT_ONLY", path });
      expect(error!.message).toContain(reason);
      expect(await all()).toEqual(before);
      expect(await tables().links.count({ filter: {} })).toBe(links);
    });
  });
}
