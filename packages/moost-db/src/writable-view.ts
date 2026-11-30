import type { AtscriptDbReadable, AtscriptDbView } from "@atscript/db";

/**
 * Whether `readable` is a `@db.view.writable` view — its entry table's read
 * model: the controller reads through the view and writes to the table
 * (since 0.1.205). Duck-typed, like the other readable probes.
 */
export function isWritableView(
  readable: AtscriptDbReadable<any>,
): readable is AtscriptDbReadable<any> & AtscriptDbView {
  return (readable as Partial<AtscriptDbView>).isWritable === true;
}

/**
 * The readable whose rows a controller over `readable` writes and versions:
 * a `@db.view.writable` view's entry table, else `readable` itself.
 */
export function rowSourceOf(readable: AtscriptDbReadable<any>): AtscriptDbReadable<any> {
  return isWritableView(readable) ? readable.entryTable : readable;
}

/**
 * The boot check of a writing controller (`AsDbController`): a table binds;
 * so does a `@db.view.writable` view whose rows are 1:1 with its table's —
 * else it throws `AtscriptDbView.writableRefusal` (the space's `getView`
 * already refuses such a view; this also covers one built past it). Any
 * other view is an error — it has no table to write to.
 */
export function assertWritableBinding(readable: AtscriptDbReadable<any>, ctorName: string): void {
  if (isWritableView(readable)) {
    const refusal = readable.writableRefusal();
    if (refusal !== undefined) throw new Error(`[moost-db] ${ctorName}: ${refusal}`);
    return;
  }
  if (!readable.isView) return;
  throw new Error(
    `[moost-db] ${ctorName}: "${readable.tableName}" is a view — AsDbController writes, and a ` +
      `view has no table to write to. Serve it read-only with AsDbReadableController ` +
      `(@ReadableController / @ViewController), or mark it @db.view.writable (it must extend ` +
      `its @db.view.for table) to read through the view and write to that table.`,
  );
}
