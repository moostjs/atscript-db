import type { AtscriptDbReadable, AtscriptDbTable } from "@atscript/db";
import { describe, expect, it } from "vite-plus/test";

/**
 * Shared cases for a table and a view built from `fixtures/json-as-stored.as`
 * (of each adapter): a value stored whole — a `@db.json` object or union, a
 * list, an encrypted object — comes back exactly as it was written, its empty
 * objects and those holding only `null` included. `selectsParts`: the adapter
 * reads a part of such a value (a document store); a SQL one refuses it.
 */

const VALUES: Array<Record<string, unknown>> = [
  {},
  { label: "x", content: {} },
  { content: { deep: {} } },
  { label: null, content: { x: null } },
  { label: null },
  { content: { x: 1, deep: {} } },
];

/** `value` in every placement of the row. */
const placed = (value: unknown): Record<string, unknown> => ({
  plain: value,
  union: value,
  mixed: value,
  list: [value, value],
  outer: { tag: "t", inner: value },
  secret: value,
});

export function defineJsonAsStoredCases(
  tableOf: () => AtscriptDbTable,
  viewOf: () => AtscriptDbReadable,
  { selectsParts }: { selectsParts: boolean },
): void {
  describe.each(VALUES.map((value) => [JSON.stringify(value), value] as const))(
    "%s comes back as written",
    (_label, value) => {
      const table = () => tableOf() as any;
      const row = { id: 1, ...placed(value) };
      /** The row `id` (without the `_id` MongoDB adds). */
      const read = async (id: number, controls = {}) => {
        const { _id, ...found } = await table().findOne({ filter: { id }, controls });
        return found;
      };

      it("by an insert", async () => {
        await table().insertOne(row);
        expect(await read(1)).toEqual(row);
        expect(await read(1, { $select: ["plain", "union", "outer"] })).toEqual({
          plain: value,
          union: value,
          outer: { tag: "t", inner: value },
        });
      });

      it("by a patch and a replace", async () => {
        await table().insertMany([
          { id: 1, ...placed({ label: "old", content: { x: 5, deep: { y: 6 } } }) },
          { id: 2, ...placed({ label: "old", content: { x: 5, deep: { y: 6 } } }) },
        ]);
        await table().updateOne(row);
        expect(await read(1)).toEqual(row);
        await table().replaceOne({ ...row, id: 2 });
        expect(await read(2)).toEqual({ ...row, id: 2 });
      });

      it("through a view", async () => {
        await table().insertOne(row);
        const [viewed] = await (viewOf() as any).findMany({ filter: {}, controls: {} });
        expect(viewed).toEqual({ id: 1, plain: value, union: value });
      });
    },
  );

  it("another member of a union keeps its empty object", async () => {
    const union = { other: "o", extra: {} };
    await (tableOf() as any).insertOne({ id: 1, union });
    const found = await (tableOf() as any).findOne({ filter: { id: 1 }, controls: {} });
    expect(found.union).toEqual(union);
  });

  it("an object inside it, selected on its own", async () => {
    const table = tableOf() as any;
    await table.insertOne({ id: 1, plain: { label: "x", content: { deep: {} } } });
    const run = table.findOne({ filter: { id: 1 }, controls: { $select: ["plain.content"] } });
    if (selectsParts) {
      expect((await run).plain).toEqual({ content: { deep: {} } });
    } else {
      await expect(run).rejects.toMatchObject({
        code: "INVALID_QUERY",
        errors: [{ path: "plain.content", code: "FIELD_IN_JSON" }],
      });
    }
  });
}
