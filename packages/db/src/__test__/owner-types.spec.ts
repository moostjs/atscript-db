import type { TValidatorOptions, Validator } from "@atscript/typescript/utils";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import type { AtscriptDbTable, DbSpace, OwnedDbTable, OwnerKeyOf, OwnerOf } from "..";
import type { OwBook, OwInvoice, OwNote } from "./fixtures/owned.as";

// Models whose types carry the names of the owner fields (`static __owner`)
declare class InvoiceModel extends OwInvoice {
  static override validator: (opts?: Partial<TValidatorOptions>) => Validator<typeof InvoiceModel>;
  static __owner: "tenantId";
}
declare class BookModel extends OwBook {
  static override validator: (opts?: Partial<TValidatorOptions>) => Validator<typeof BookModel>;
  static __owner: "tenantId" | "bookId";
}
type Invoice = typeof InvoiceModel;
type Book = typeof BookModel;

/** Checked by the compiler, never run. */
function _types(space: DbSpace, invoice: Invoice, book: Book, note: typeof OwNote): void {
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
    // a bound table is a table like any other, for code that takes one
    expectTypeOf<ReturnType<OwnedDbTable<Invoice>["of"]>>().toExtend<AtscriptDbTable<Invoice>>();
  });
});
