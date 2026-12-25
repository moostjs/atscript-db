/**
 * Managed views: the `CREATE OR ALTER VIEW` statement (the shared view
 * builder with the T-SQL dialect), the stored-definition compare that keeps
 * an unchanged view untouched, and the exact columns a view reads as text.
 */
import { aliasTargetOf } from "@atscript/db";
import type { AtscriptDbReadable, AtscriptDbView, TDbFieldMeta } from "@atscript/db";
import { buildCreateView } from "@atscript/db-sql-tools";
import type { SqlDialect } from "@atscript/db-sql-tools";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import { mssqlAggregateArg } from "./aggregates";
import { errorNumber } from "./driver/driver-error";
import { qi } from "./quote";
import { mssqlTypeFromField } from "./type-mapper";

/** The stored text of the view named by the param (quoted, maybe schema-qualified); NULL when there is none. */
export const VIEW_DEFINITION_SQL = `SELECT OBJECT_DEFINITION(OBJECT_ID(?, N'V')) AS "d"`;

/** The keyword prefix SQL Server rewrites when it stores a view (`CREATE OR ALTER` → `CREATE   `). */
const CREATE_VIEW_PREFIX = /^\s*CREATE\s+(?:OR\s+ALTER\s+)?VIEW\s+/i;

/** Finds the readable of a table or view type in the space (`undefined` when it has none). */
export type TReadableOf = (type: TAtscriptAnnotatedType) => AtscriptDbReadable | undefined;

/**
 * The table field each aggregate of `view` reads, keyed by its rendered
 * source (`"scope"."column"`, the text the view builder passes to
 * `aggregateArg`): a view aggregate then follows the rules of a grouped
 * query (`mssqlAggregateArg`) — a decimal average with 4 more decimals, an
 * exact sum of a BIGINT column, `min` / `max` of a boolean through TINYINT.
 * A source that is a view gives the table field its column holds, where it
 * holds one. `COUNT(*)`, JSON leaves and sources not found stay without a
 * field (the rules that need none still apply).
 */
export function aggregateSourceFields(
  view: AtscriptDbView,
  readableOf: TReadableOf,
): Map<string, TDbFieldMeta> {
  const plan = view.viewPlan;
  const types = new Map<string, () => TAtscriptAnnotatedType>([
    [plan.entryTable, plan.entryType],
    ...plan.joins.map((join): [string, () => TAtscriptAnnotatedType] => [
      join.scope,
      join.targetType,
    ]),
  ]);
  const fields = new Map<string, TDbFieldMeta>();
  for (const m of view.getViewColumnMappings()) {
    if (!m.aggFn || m.sourceColumn === "*" || m.json) continue;
    const key = `${qi(m.sourceTable)}.${qi(m.sourceColumn)}`;
    if (fields.has(key)) continue;
    const type = types.get(m.sourceTable)?.();
    const source = type && readableOf(aliasTargetOf(type) ?? type);
    const field = source?.fieldDescriptors.find(
      (f) => !f.ignored && f.physicalName === m.sourceColumn,
    );
    if (field) fields.set(key, field.viewSourceField ?? field);
  }
  return fields;
}

/**
 * `CREATE OR ALTER VIEW <name> AS <select>`: the shared builder
 * (`buildCreateView`) with `dialect`, its aggregates given their source
 * fields ({@link aggregateSourceFields}).
 *
 * @throws before anything runs, for what the builder cannot render (a
 *   `matches` predicate)
 */
export function renderView(
  view: AtscriptDbView,
  name: string,
  dialect: SqlDialect,
  sourceFields: ReadonlyMap<string, TDbFieldMeta> = new Map(),
): string {
  const viewDialect: SqlDialect = {
    ...dialect,
    aggregateArg: (fn, arg, src) =>
      mssqlAggregateArg(fn, arg, { ...src, field: src.field ?? sourceFields.get(arg) }),
  };
  return buildCreateView(viewDialect, name, view.viewPlan, view.getViewColumnMappings(), (ref) =>
    view.resolveFieldRef(ref, qi),
  );
}

/**
 * Whether the stored definition of a view (`OBJECT_DEFINITION`) is the
 * statement `ddl`: SQL Server keeps a view's text as submitted, except that
 * `CREATE OR ALTER VIEW` is stored as `CREATE   VIEW`, so both are compared
 * without their keyword prefix.
 */
export function sameViewDefinition(stored: string, ddl: string): boolean {
  return stored.replace(CREATE_VIEW_PREFIX, "") === ddl.replace(CREATE_VIEW_PREFIX, "");
}

/**
 * The error of a failed `CREATE OR ALTER VIEW`: 8117 (SQL Server has no
 * `MIN` / `MAX` of a BIT, reached by a boolean JSON leaf) with a message
 * naming the view; any other error as is.
 */
export function viewCreateError(view: AtscriptDbView, error: unknown): unknown {
  if (errorNumber(error) !== 8117) return error;
  return new Error(
    `View "${view.tableName}": SQL Server cannot take min / max of a boolean value (${(error as Error).message})`,
  );
}

/**
 * The exact columns of a view: its `decimal` and `long` columns (physical
 * name → SQL Server type), read through a text cast and compared through a
 * DECIMAL cast. A `long` view column can be a `DECIMAL(38, 0)` sum, which the
 * driver reads as a lossy JS number.
 */
export function exactViewColumns(fields: readonly TDbFieldMeta[]): Map<string, string> {
  return new Map(
    fields
      .filter(
        (f) =>
          (f.designType === "decimal" || f.designType === "long") &&
          !f.ignored &&
          !f.encrypted &&
          f.storage !== "json",
      )
      .map((f) => [f.physicalName, mssqlTypeFromField(f)]),
  );
}
