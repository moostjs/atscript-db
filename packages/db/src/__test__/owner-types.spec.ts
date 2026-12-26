import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import type {
  AtscriptDbTable,
  AtscriptDbView,
  DbSpace,
  OwnedDbTable,
  OwnerKeyOf,
  OwnerOf,
} from "..";
import type { OwBook, OwInvoice, OwNote, OwTag, OwVouched } from "./fixtures/owned.as";

type Invoice = typeof OwInvoice;
type Book = typeof OwBook;

/** Checked by the compiler, never run. */
function _types(space: DbSpace, invoice: Invoice, book: Book, note: typeof OwNote): void {
  _more(space, note as never, note as never);
  const invoices = space.getTable(invoice);
  // @ts-expect-error — nobody said whose rows
  void invoices.findMany({ filter: {}, controls: {} });
  // @ts-expect-error — nor here
  void invoices.insertOne({ id: "i", number: 1, state: "s", amount: 1 });
  // @ts-expect-error — nor here
  void invoices.deleteMany({});
  void invoices.primaryKeys;

  const mine = invoices.of("a");
  void mine.findMany({ filter: { state: "open" }, controls: {} });
  void mine.insertOne({ id: "i", number: 1, state: "s", amount: 1 });
  void mine.replaceOne({ id: "i", number: 1, state: "s", amount: 1 });
  void invoices.ofAll().count({ filter: {} });
  // @ts-expect-error — a text, as the field is
  invoices.of(5);
  // @ts-expect-error — one field takes its value
  invoices.of({ tenantId: "a" });
  // @ts-expect-error — nothing is no owner
  invoices.of(undefined);

  const books = space.getTable(book);
  void books.of({ tenantId: "a", bookId: 1 }).findMany({ filter: {}, controls: {} });
  // @ts-expect-error — each field
  books.of({ tenantId: "a" });
  // @ts-expect-error — each field
  books.of("a");

  void space.of({ tenantId: "a" }).getTable(invoice).findMany({ filter: {}, controls: {} });
  // A model without an owner, and one the types know nothing about
  void space.getTable(note).findMany({ filter: {}, controls: {} });
  void space.getTable(note as never).findMany({ filter: {}, controls: {} } as never);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  void space.getTable(note as any).findMany({ filter: {}, controls: {} });
}

function _more(space: DbSpace, tag: typeof OwTag, vouched: typeof OwVouched): void {
  // The owner is filled in where a row is written
  const tags = space.getTable(tag).of("a");
  void tags.insertMany([{ label: "x" }, { tenantId: "a", label: "x" }]);
  void tags.replaceOne({ id: "t", label: "x" });
  void tags.replaceMany({ label: "y" }, { label: "x" });
  void space.of({ tenantId: "a" }).getTable(tag).insertOne({ label: "x" });
  const view = space.getView(vouched);
  // @ts-expect-error — a view that names its owner
  void view.findMany({ filter: {}, controls: {} });
  void view.of("a").findMany({ filter: {}, controls: {} });
}

// The type of a table, taken from the method for one model
type NoteTable = ReturnType<typeof DbSpace.prototype.getTable<typeof OwNote>>;
type NoteView = ReturnType<typeof DbSpace.prototype.getView<typeof OwNote>>;

describe("the types of a table with an owner", () => {
  it("name its fields and what of() takes", () => {
    expect(typeof _types).toBe("function");
    expectTypeOf<OwnerKeyOf<Book>>().toEqualTypeOf<"tenantId" | "bookId">();
    expectTypeOf<OwnerKeyOf<typeof OwNote>>().toEqualTypeOf<never>();
    expectTypeOf<OwnerOf<Invoice>>().toEqualTypeOf<string>();
    expectTypeOf<OwnerOf<Book>>().toEqualTypeOf<{
      readonly tenantId: string;
      readonly bookId: number;
    }>();
    expectTypeOf<NoteTable>().toEqualTypeOf<AtscriptDbTable<typeof OwNote>>();
    expectTypeOf<NoteView>().toEqualTypeOf<AtscriptDbView<typeof OwNote>>();
    // a bound table is a table like any other, for code that takes one
    expectTypeOf<ReturnType<OwnedDbTable<Invoice>["of"]>>().toExtend<AtscriptDbTable<Invoice>>();
  });
});
