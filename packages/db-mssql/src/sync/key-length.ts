/**
 * Rule 3's key length belongs to index sync. A text field without a length
 * of its own is `NVARCHAR(255)` when keyed (an index member, a foreign-key
 * target, a field with a default) and `NVARCHAR(MAX)` otherwise. Index sync
 * narrows the column right before an index over it is created and widens it
 * after the last one is gone; introspection reports such a column's live
 * 255 / MAX as the model's type, so adding or dropping an index is index work
 * only (no type change, nothing destructive). Narrowing refuses a longer
 * value (2628) instead of cutting it. A column of the table's full-text
 * index releases it first (SQL Server refuses the type change, 7614) —
 * never inside a transaction (574): an index restored inside the column
 * transaction narrows a member `syncColumns` released it for beforehand
 * (`structuralColumns`).
 */
import type { TDbFieldMeta, TDbIndex } from "@atscript/db";

import { errorNumber } from "../driver/driver-error";
import { releaseFullText } from "../fulltext/sync";
import {
  KEY_TEXT_TYPE,
  MAX_TEXT_TYPE,
  mssqlCollateClause,
  mssqlTypeFromField,
} from "../type-mapper";
import { readColumnsByName, readIndexedColumns } from "./catalog";
import type { TLiveColumn } from "./catalog";
import { alterColumnSql } from "./column-ddl";
import { boundTable, modelField, run } from "./context";
import type { TMssqlSyncContext } from "./context";

/**
 * A text field whose length rule 3 alone decides: `NVARCHAR(255)` when keyed
 * (a plain / unique index member, a foreign-key target, a default),
 * `NVARCHAR(MAX)` otherwise. No `@expect.maxLength`, no `char` tag, no uuid
 * default, no `@db.mssql.type`, not encrypted, not derived, not a
 * foreign-key column, not a primary-key part.
 */
export function isRule3Text(field: TDbFieldMeta): boolean {
  if (
    field.ignored ||
    field.encrypted ||
    field.derived ||
    field.fkTargetField ||
    field.isPrimaryKey
  ) {
    return false;
  }
  const meta = field.type?.metadata;
  if (meta?.has("db.mssql.type") || meta?.has("expect.maxLength")) return false;
  if (field.defaultValue?.kind === "fn" && field.defaultValue.fn === "uuid") return false;
  return mssqlTypeFromField(field, true) === KEY_TEXT_TYPE;
}

/**
 * The type introspection reports for a live column: for a rule-3 text field
 * whose live type is `NVARCHAR(255)` or `NVARCHAR(MAX)`, the model's type;
 * otherwise the live type. Keeps the key length out of the column diff:
 * index sync owns it.
 */
export function reportedType(
  field: TDbFieldMeta | undefined,
  live: Pick<TLiveColumn, "type">,
  modelType: string | undefined,
): string {
  if (
    field &&
    modelType !== undefined &&
    isRule3Text(field) &&
    (live.type === KEY_TEXT_TYPE || live.type === MAX_TEXT_TYPE)
  ) {
    return modelType;
  }
  return live.type;
}

/**
 * Before `index` is created: each rule-3 member still `NVARCHAR(MAX)` live
 * becomes `NVARCHAR(255)` (its collation and nullability kept).
 *
 * @throws the rule-3 message when a value is longer than 255 characters
 */
export async function fitKeyLengths(ctx: TMssqlSyncContext, index: TDbIndex): Promise<void> {
  const table = boundTable(ctx);
  const members = index.fields
    .map((f) => modelField(table, f.name))
    .filter((f): f is TDbFieldMeta => f !== undefined && isRule3Text(f));
  if (members.length === 0) return;
  const live = await readColumnsByName(ctx.exec(), table.quoted);
  for (const field of members) {
    const col = live.get(field.physicalName);
    if (col?.type !== MAX_TEXT_TYPE) continue;
    const sql = alterColumnSql(
      table.quoted,
      col.name,
      KEY_TEXT_TYPE,
      mssqlCollateClause(field, KEY_TEXT_TYPE, col.collation),
      col.nullable,
    );
    await releaseFullText(ctx, [col.name]);
    try {
      await run(ctx, sql);
    } catch (error) {
      if (errorNumber(error) !== 2628) throw error;
      throw new Error(
        `Column "${col.name}" must be ${KEY_TEXT_TYPE} to be indexed (it is keyed: rule 3), but a value is longer: ${(error as Error).message}`,
        { cause: error },
      );
    }
  }
}

/**
 * After index sync: each rule-3 column the model has as `NVARCHAR(MAX)` that
 * is still `NVARCHAR(255)` live, in no index and without a default, becomes
 * `NVARCHAR(MAX)` again. An in-sync table issues no DDL here.
 */
export async function widenKeyLengths(ctx: TMssqlSyncContext): Promise<void> {
  const table = boundTable(ctx);
  const unkeyed = table.readable.fieldDescriptors.filter(
    (f) => isRule3Text(f) && table.typeMapper(f) === MAX_TEXT_TYPE,
  );
  if (unkeyed.length === 0) return;
  const live = await readColumnsByName(ctx.exec(), table.quoted);
  const narrow = unkeyed.filter((f) => {
    const col = live.get(f.physicalName);
    return col?.type === KEY_TEXT_TYPE && col.dfName === undefined;
  });
  if (narrow.length === 0) return;
  const indexed = await readIndexedColumns(ctx.exec(), table.quoted);
  for (const field of narrow) {
    if (indexed.has(field.physicalName)) continue;
    const col = live.get(field.physicalName)!;
    await releaseFullText(ctx, [col.name]);
    await run(
      ctx,
      alterColumnSql(
        table.quoted,
        col.name,
        MAX_TEXT_TYPE,
        mssqlCollateClause(field, MAX_TEXT_TYPE, col.collation),
        col.nullable,
      ),
    );
  }
}
