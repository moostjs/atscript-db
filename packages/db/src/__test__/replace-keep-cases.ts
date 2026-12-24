import { expect, it } from "vite-plus/test";

// The `keep` option of `replaceOne` / `bulkReplace`, the same on every
// adapter: run by the adapter packages' `replace-keep*.spec.ts` over their
// copy of `fixtures/replace-keep.as`.

type Row = Record<string, any>;

/** The stored row 1 every case starts from (`secret` is encrypted, `pin` write-only). */
export const STORED: Row = {
  id: 1,
  code: "C1",
  title: "t",
  level: "gold",
  note: "n",
  info: { a: "A", b: "B", deep: { x: "X", y: "Y" } },
  strict: { a: "SA", b: "SB" },
  def: { a: "DA", b: "DB" },
  req: { a: "RA", b: "RB" },
  payload: { a: "PA", b: "PB" },
  items: [{ n: "i1", q: "q1" }],
  secret: "s",
  pin: "p",
  origin: "web",
  made: { x: "MX", y: "MY" },
  ownerId: 1,
};

const sorted = (paths: string[]): string[] => paths.toSorted((a, b) => a.localeCompare(b));

/** Every field but the key and `title`. */
const ALL = Object.keys(STORED).filter((f) => f !== "id" && f !== "title");

/** `row` without what the store writes itself, and without NULLs (a document store has none). */
export const bare = (row: Row): Row => {
  const { _id, version: _v, revs: _r, updatedAt: _u, ...rest } = row;
  const strip = (value: any): any => {
    if (Array.isArray(value)) return value.map(strip);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== null && v !== undefined)
        .map(([k, v]) => [k, strip(v)]),
    );
  };
  return strip(rest);
};

/** `docs`: the table; owners 1 and 2 and the row {@link STORED} are inserted before each case. */
export function replaceKeepCases(docs: () => any): void {
  const stored = async (id = 1) => bare(await docs().findById(id));

  it("a field left out keeps its stored value, a required one included; the others are reset", async () => {
    const before = await docs().findById(1);
    const r = await docs().replaceOne({ id: 1, title: "new" }, { keep: ALL });
    expect(r.matchedCount).toBe(1);
    expect(await stored()).toEqual({ ...STORED, title: "new" });
    const after = await docs().findById(1);
    expect(after.version).toBe(before.version + 1);
    expect(after.revs).toBe(before.revs + 1);
    expect(after.updatedAt).toBeTypeOf("number");
    // Without the option: the defaults and empty values, a missing required field refused.
    await docs().replaceOne({ id: 1, code: "C2", req: { b: "x" }, ownerId: 2 });
    expect(await stored()).toEqual({
      id: 1,
      code: "C2",
      level: "std",
      def: { a: "da", b: "db" },
      req: { b: "x" },
      origin: "web",
      made: STORED.made,
      ownerId: 2,
    });
    await expect(docs().replaceOne({ id: 1, req: { b: "x" }, ownerId: 2 })).rejects.toThrow(/code/);
    await expect(docs().replaceOne({ id: 1, code: "C", req: { b: "x" } })).rejects.toThrow(/owner/);
  });

  it("a value the row carries is written, a null included", async () => {
    await docs().replaceOne(
      { id: 1, code: "C9", note: null, info: null, ownerId: 2, payload: { b: "PX" } },
      { keep: ALL },
    );
    const { note: _n, info: _i, title: _t, ...rest } = STORED;
    expect(await stored()).toEqual({ ...rest, code: "C9", ownerId: 2, payload: { b: "PX" } });
  });

  it("a field inside an object is kept on its own", async () => {
    const keep = [...ALL.filter((f) => f !== "info"), "info.b", "info.deep.y"];
    await docs().replaceOne({ id: 1, title: "t", info: { a: "A2" } }, { keep });
    expect(await stored()).toEqual({ ...STORED, info: { ...STORED.info, a: "A2" } });
    await docs().replaceOne({ id: 1, title: "t", info: { deep: { x: "X2" } } }, { keep });
    expect(await stored()).toEqual({ ...STORED, info: { b: "B", deep: { x: "X2", y: "Y" } } });
    // A `$` value stays data next to a kept field.
    await docs().replaceOne({ id: 1, title: "t", info: { a: "$info.b" } }, { keep });
    expect((await stored()).info).toEqual({ a: "$info.b", b: "B", deep: { x: "X2", y: "Y" } });
  });

  it("an object holding a kept field, left out, is kept whole — default and required fields or not", async () => {
    const parts = ["info.deep.y", "strict.b", "def.b", "req.b"];
    const keep = [...ALL.filter((f) => !parts.some((p) => p.startsWith(`${f}.`))), ...parts];
    await docs().replaceOne({ id: 1, title: "t" }, { keep });
    expect(await stored()).toEqual(STORED);
    // Sent, its other fields are written, reset or required; a nested object left out is kept.
    await docs().replaceOne(
      { id: 1, title: "t", info: { a: "A2" }, strict: { a: "S2" }, def: {}, req: { a: "R2" } },
      { keep },
    );
    expect(await stored()).toEqual({
      ...STORED,
      info: { a: "A2", deep: { x: "X", y: "Y" } },
      strict: { a: "S2", b: "SB" },
      def: { b: "DB" },
      req: { a: "R2", b: "RB" },
    });
    await expect(
      docs().replaceOne({ id: 1, title: "t", strict: {} }, { keep }),
    ).rejects.toMatchObject({ errors: [{ path: "strict.a" }] });
  });

  it("a create-only object stays as stored, whatever part of it is named", async () => {
    await docs().replaceOne({ id: 1, title: "x" }, { keep: [...ALL, "made.x"] });
    expect(await stored()).toEqual({ ...STORED, title: "x" });
    await docs().replaceOne(
      { id: 1, title: "y" },
      { keep: [...ALL.filter((f) => f !== "made"), "made.y"] },
    );
    expect(await stored()).toEqual({ ...STORED, title: "y" });
  });

  it("nothing stored in a kept field: the object stays as the row leaves it", async () => {
    await docs().insertOne({ id: 2, code: "C2", req: { b: "b" }, ownerId: 1 });
    const keep = [...ALL.filter((f) => f !== "info"), "info.b"];
    await docs().replaceOne({ id: 2, title: "t" }, { keep });
    const def = { a: "da", b: "db" };
    const row = { id: 2, code: "C2", level: "std", def, req: { b: "b" }, ownerId: 1, title: "t" };
    expect(await stored(2)).toEqual(row);
    expect((await docs().findById(2)).info ?? null).toBeNull();
    await docs().replaceOne({ id: 2, title: "t", info: { a: "A" } }, { keep });
    expect(await stored(2)).toEqual({ ...row, info: { a: "A" } });
  });

  it("a field inside a value stored whole keeps that value whole", async () => {
    const keep = [...ALL.filter((f) => f !== "payload" && f !== "items"), "payload.b", "items.q"];
    await docs().replaceOne({ id: 1, title: "t" }, { keep });
    expect(await stored()).toEqual(STORED);
  });

  it("bulkReplace: per row", async () => {
    await docs().insertOne({ ...STORED, id: 2, code: "C2", level: "silver" });
    await docs().bulkReplace(
      [
        { id: 1, title: "a" },
        { id: 2, title: "b", level: "x" },
      ],
      {
        keep: ALL,
      },
    );
    expect(await stored(1)).toEqual({ ...STORED, title: "a" });
    expect(await stored(2)).toEqual({ ...STORED, id: 2, code: "C2", title: "b", level: "x" });
  });

  it('the row itself, `""` in the table\'s field map, is no field to keep', async () => {
    await docs().replaceOne({ id: 1, title: "new" }, { keep: ["", ...ALL] });
    expect(await stored()).toEqual({ ...STORED, title: "new" });
  });

  it("the key, the version and the stamps follow their own rules; an unknown name is refused", async () => {
    const before = await docs().findById(1);
    const keep = [...ALL, "id", "version", "revs", "updatedAt", "owner", "owner.name"];
    await docs().replaceOne({ id: 1, title: "t", $cas: { version: before.version } }, { keep });
    const after = await docs().findById(1);
    expect(after).toMatchObject({ version: before.version + 1, revs: before.revs + 1 });
    const stale = { id: 1, title: "x", $cas: { version: before.version } };
    expect((await docs().replaceOne(stale, { keep })).matchedCount).toBe(0);
    await expect(docs().replaceOne({ id: 1 }, { keep: ["nope"] })).rejects.toThrow(/nope/);
  });

  it("the write guard sees which fields a row keeps, and may fill one", async () => {
    const seen: unknown[] = [];
    await docs().replaceOne(
      { id: 1, title: "t", info: { a: "A2" } },
      {
        keep: ["code", "note", "level", "req", "ownerId", "info.b"],
        guard: (ctx: any) => {
          seen.push(sorted(ctx.keptFields(0)));
          ctx.rows[0].note = "server";
          seen.push(sorted(ctx.keptFields(0)));
        },
      },
    );
    expect(seen).toEqual([
      ["code", "info.b", "level", "made", "note", "origin", "ownerId", "req"],
      ["code", "info.b", "level", "made", "origin", "ownerId", "req"],
    ]);
    expect(await stored()).toEqual({
      id: 1,
      code: "C1",
      title: "t",
      level: "gold",
      note: "server",
      info: { a: "A2", b: "B" },
      def: { a: "da", b: "db" },
      req: STORED.req,
      origin: "web",
      made: STORED.made,
      ownerId: 1,
    });
    // A foreign key a nested to-one object sets is written, not kept.
    seen.length = 0;
    await docs().replaceOne(
      { id: 1, title: "t", owner: { id: 2, name: "o2" } },
      { keep: ALL, guard: (ctx: any) => seen.push(...ctx.keptFields(0)) },
    );
    expect(seen).toContain("code");
    expect(seen).not.toContain("ownerId");
    expect((await stored()).ownerId).toBe(2);
  });
}
