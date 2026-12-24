import { expect, it } from "vite-plus/test";

/**
 * What an exclusion `$select` leaves out on the adapters that store documents
 * (memory, MongoDB): the field at each path, in every object of an array on
 * the way. A field hidden from a caller is left out this way.
 *
 * Fixture: `PxOrder` (each package's `fixtures/exclusions.as`).
 */
export const PX_ROWS = [
  {
    id: 1,
    note: "n",
    address: { city: "c", zip: "z" },
    lines: [
      {
        sku: "a",
        price: 1,
        parts: [
          { name: "p", cost: 5 },
          { name: "q", cost: 6 },
        ],
      },
      { sku: "b", price: 2 },
    ],
    extra: { open: "o", secret: "s" },
  },
  { id: 2, address: { city: "d" }, lines: [] },
];

const CASES: Array<[paths: string[], first: object, second: object]> = [
  [["note"], { note: undefined }, {}],
  [["address"], { address: undefined }, { address: undefined }],
  [["address.zip"], { address: { city: "c" } }, {}],
  [["lines"], { lines: undefined }, { lines: undefined }],
  [
    ["lines.price"],
    {
      lines: [
        {
          sku: "a",
          parts: [
            { name: "p", cost: 5 },
            { name: "q", cost: 6 },
          ],
        },
        { sku: "b" },
      ],
    },
    {},
  ],
  [
    ["lines.parts.cost"],
    {
      lines: [
        { sku: "a", price: 1, parts: [{ name: "p" }, { name: "q" }] },
        { sku: "b", price: 2 },
      ],
    },
    {},
  ],
  [
    ["lines.parts"],
    {
      lines: [
        { sku: "a", price: 1 },
        { sku: "b", price: 2 },
      ],
    },
    {},
  ],
  [["extra.secret"], { extra: { open: "o" } }, {}],
  [
    ["note", "lines.price", "lines.parts", "extra"],
    { note: undefined, lines: [{ sku: "a" }, { sku: "b" }], extra: undefined },
    {},
  ],
];

/** `table` holds {@link PX_ROWS}. */
export function defineExclusionCases(table: () => any): void {
  it.each(CASES)("leaves out %j", async (paths, first, second) => {
    const rows: any[] = await table().findMany({
      filter: {},
      controls: { $select: Object.fromEntries(paths.map((p) => [p, 0])), $sort: { id: 1 } },
    });
    // (MongoDB rows carry an `_id` of their own; an absent field may read `null`)
    const shown = rows.map(({ _id, ...row }) =>
      Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null)),
    );
    expect(shown).toEqual([
      { ...PX_ROWS[0], ...first },
      { ...PX_ROWS[1], ...second },
    ]);
  });
}
