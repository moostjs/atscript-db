import type { AtscriptDbReadable, TDbFieldMeta, TDbIndex, TGenericLogger } from "@atscript/db";
import type { SqlDialect } from "@atscript/db-sql-tools";

import type { TLiveFullText } from "../fulltext/plan";
import type { TMssqlExecutor } from "../types";

/** What the schema-sync steps need of `MssqlAdapter` (built by its `_syncContext()`). */
export interface TMssqlSyncContext {
  /** The open transaction of the driver, else the pool (read it per statement). */
  exec(): TMssqlExecutor;
  /** Runs `fn` in one transaction (`withTransaction`: joins an open one). */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  /** Logs a statement (verbose mode). */
  log(sql: string): void;
  logger: TGenericLogger;
  /** The bound table. Absent on an administrative adapter. */
  table?: TMssqlSyncTable;
  /** `"s"."name"`: in `schema`, else in the bound table's schema, else unqualified (the login's default schema). */
  qualify(name: string, schema?: string): string;
  /**
   * A structural step dropped the table's full-text index `index`
   * (`releaseFullText`): index sync re-creates it and reports a change only
   * against its definition; a failed step re-creates it as it was.
   */
  releasedFullText(index: TLiveFullText): void;
  /**
   * The quoted names of the tables in the adapter's space (the bound one
   * among them): their foreign keys are the model's, which sync may drop for
   * an index — their own sync puts back the ones their model declares.
   */
  spaceTables(): string[];
}

/** The bound table of a {@link TMssqlSyncContext}. */
export interface TMssqlSyncTable {
  /** Unqualified (constraint names are built from it). */
  name: string;
  /** `"s"."t"`. */
  quoted: string;
  readable: AtscriptDbReadable;
  /** The primary key's IDENTITY column and its first value. */
  identity?: { column: string; start: number };
  /** The adapter's `typeMapper`. */
  typeMapper(field: TDbFieldMeta): string;
  /** The dialect derived columns are created with (`ddlDialect`: JSON leaves typed or lax, rule 23). */
  dialect: SqlDialect;
  /**
   * The physical columns of `index` it never filters on (`createIndexSql`):
   * the index allows one empty value there (the adapter's `_unfilteredMembers`).
   */
  unfiltered: (index: TDbIndex) => ReadonlySet<string>;
}

/** Logs and runs one DDL statement. */
export async function run(ctx: TMssqlSyncContext, sql: string): Promise<void> {
  ctx.log(sql);
  await ctx.exec().exec(sql);
}

/** The bound table, or a clear error on an administrative adapter. */
export function boundTable(ctx: TMssqlSyncContext): TMssqlSyncTable {
  if (!ctx.table) throw new Error("This schema-sync step needs a table bound to the adapter");
  return ctx.table;
}

/** The model field stored in the physical column `name` (not ignored), if any. */
export function modelField(table: TMssqlSyncTable, name: string): TDbFieldMeta | undefined {
  return table.readable.fieldDescriptors.find((f) => !f.ignored && f.physicalName === name);
}
