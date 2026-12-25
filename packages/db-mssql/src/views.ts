/**
 * Managed views: the `CREATE OR ALTER VIEW` statement (the shared view
 * builder with the T-SQL dialect), the stored-definition compare that keeps
 * an unchanged view untouched, and the exact columns a table or view reads
 * as text.
 */
import { aliasTargetOf, exactKindOf } from "@atscript/db";
import type {
  AtscriptDbReadable,
  AtscriptDbView,
  DbSpace,
  TDbFieldMeta,
  TGenericLogger,
} from "@atscript/db";
import { buildCreateView } from "@atscript/db-sql-tools";
import type { SqlDialect } from "@atscript/db-sql-tools";

import { mssqlAggregateArg, storedAsBigint } from "./aggregates";
import { errorNumber } from "./driver/driver-error";
import { qi } from "./quote";
import { mssqlTypeFromField } from "./type-mapper";

/** The stored text of the view named by the param (quoted, maybe schema-qualified); NULL when there is none. */
export const VIEW_DEFINITION_SQL = `SELECT OBJECT_DEFINITION(OBJECT_ID(?, N'V')) AS "d"`;

/** The keyword prefix SQL Server rewrites when it stores a view (`CREATE OR ALTER` → `CREATE   `). */
const CREATE_VIEW_PREFIX = /^\s*CREATE\s+(?:OR\s+ALTER\s+)?VIEW\s+/i;

/**
 * The table or view of `type` (the view's source `scope`) in `space`;
 * `undefined` without either, or when the space refuses it — then with a
 * warning on `logger`.
 */
function readableOf(
  view: AtscriptDbView,
  scope: string,
  space: DbSpace | undefined,
  logger: TGenericLogger | undefined,
): AtscriptDbReadable | undefined {
  const { entryTable, entryType, joins } = view.viewPlan;
  const type =
    scope === entryTable ? entryType() : joins.find((join) => join.scope === scope)?.targetType();
  if (!space || !type) return undefined;
  try {
    return space.get(aliasTargetOf(type) ?? type);
  } catch (error) {
    logger?.warn(
      `[atscript/db-mssql] View "${view.tableName}": its source "${scope}" is refused by the space, so its aggregates go without the source's field types (${(error as Error).message})`,
    );
    return undefined;
  }
}

/**
 * The table field each aggregate of `view` reads, keyed by its rendered
 * source (`"scope"."column"`, the text the view builder passes to
 * `aggregateArg`): a view aggregate then follows the rules of a grouped
 * query (`mssqlAggregateArg`) — a decimal average with 4 more decimals, an
 * exact sum of a BIGINT column, `min` / `max` of a boolean through TINYINT.
 * A source that is a view gives the table field its column holds, where it
 * holds one. `COUNT(*)`, JSON leaves and sources not found in `space` stay
 * without a field (the rules that need none still apply).
 */
function aggregateSourceFields(
  view: AtscriptDbView,
  space: DbSpace | undefined,
  logger?: TGenericLogger,
): Map<string, TDbFieldMeta> {
  const readables = new Map<string, AtscriptDbReadable | undefined>();
  const fields = new Map<string, TDbFieldMeta>();
  for (const m of view.getViewColumnMappings()) {
    if (!m.aggFn || m.sourceColumn === "*" || m.json) continue;
    if (!readables.has(m.sourceTable)) {
      readables.set(m.sourceTable, readableOf(view, m.sourceTable, space, logger));
    }
    const field = readables
      .get(m.sourceTable)
      ?.columnDescriptors.find((f) => f.physicalName === m.sourceColumn);
    if (field) fields.set(sourceKey(m.sourceTable, m.sourceColumn), field.viewSourceField ?? field);
  }
  return fields;
}

/** The rendered source of an aggregate, `"scope"."column"` (the key of {@link aggregateSourceFields}). */
function sourceKey(scope: string, column: string): string {
  return `${qi(scope)}.${qi(column)}`;
}

/**
 * `CREATE OR ALTER VIEW <name> AS <select>`: the shared builder
 * (`buildCreateView`) with `dialect`, its aggregates given their source
 * fields from `space` ({@link aggregateSourceFields}; none without it, a
 * source the space refuses with a warning on `logger`).
 *
 * @throws before anything runs, for what the builder cannot render (a
 *   `matches` predicate)
 */
export function renderView(
  view: AtscriptDbView,
  name: string,
  dialect: SqlDialect,
  space?: DbSpace,
  logger?: TGenericLogger,
): string {
  const fields = aggregateSourceFields(view, space, logger);
  const viewDialect: SqlDialect = {
    ...dialect,
    aggregateArg: (fn, arg, src) => mssqlAggregateArg(fn, arg, { ...src, field: fields.get(arg) }),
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
 * The error of a failed `CREATE OR ALTER VIEW` of view `name`: 8117 (SQL
 * Server has no `MIN` / `MAX` of a BIT, reached by a boolean JSON leaf) with
 * a message naming the view; any other error as is.
 */
export function viewCreateError(name: string, error: unknown): unknown {
  if (errorNumber(error) !== 8117) return error;
  return new Error(
    `View "${name}": SQL Server cannot take min / max of a boolean value (${(error as Error).message})`,
  );
}

/** A `decimal` / `long` column that the core reads, writes and compares by its kind. */
function exactField(f: TDbFieldMeta): boolean {
  return (
    exactKindOf(f.designType) !== undefined && !f.ignored && !f.encrypted && f.storage !== "json"
  );
}

/**
 * The exact columns of a table (physical name → SQL Server type), read
 * through a text cast (`exactTextSql`) and compared through a DECIMAL cast:
 * its `decimal` columns (a `long` reads exactly anyway).
 */
export function exactColumns(fields: readonly TDbFieldMeta[]): Map<string, string> {
  return new Map(
    fields
      .filter((f) => f.designType === "decimal" && exactField(f))
      .map((f) => [f.physicalName, mssqlTypeFromField(f)]),
  );
}

/**
 * The exact columns of a view, like {@link exactColumns}: its `decimal` and
 * `long` columns whose value is exact — a column of a managed view by what
 * it holds:
 *
 * - a table field's values (`viewSourceField`: the column, or `min` / `max`
 *   over it, through views over views) when that field is `decimal` / `long`;
 * - else a value of its own over a `decimal` / `long` source (`exact`: a sum
 *   or average), or the `sum` of a column stored as BIGINT (a
 *   `DECIMAL(38, 0)`, `mssqlAggregateArg`).
 *
 * Any other holds a FLOAT (a sum or average of numbers, `min` / `max` of
 * one): it reads as a number, which the core writes as the kind's text. The
 * SQL type is left unknown (`""`): it follows the source, MONEY too, and
 * `exactTextSql` prints any exact type in full. An external view's
 * `decimal` and `long` columns are all exact (its SQL is not known).
 */
export function exactViewColumns(
  view: AtscriptDbView,
  space?: DbSpace,
  logger?: TGenericLogger,
): Map<string, string> {
  let exact = view.fieldDescriptors.filter(exactField);
  if (!view.isExternal && exact.length > 0) {
    const mappings = new Map(view.getViewColumnMappings().map((m) => [m.viewColumn, m]));
    const sources = aggregateSourceFields(view, space, logger);
    exact = exact.filter((f) => {
      if (f.viewSourceField) return exactKindOf(f.viewSourceField.designType) !== undefined;
      const m = mappings.get(f.physicalName);
      if (m?.exact) return true;
      return (
        m?.aggFn === "sum" && storedAsBigint(sources.get(sourceKey(m.sourceTable, m.sourceColumn)))
      );
    });
  }
  return new Map(exact.map((f) => [f.physicalName, ""]));
}
