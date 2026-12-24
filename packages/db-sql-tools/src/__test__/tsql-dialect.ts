import type { AtscriptQueryFieldRef } from "@atscript/db";

import { sqlStringLiteral } from "../common";
import type { SqlDialect } from "../dialect";
import { parseRegexString, regexToLike } from "../regex";

/** A view plan's type reference, identified by its scope name. */
export const typeOf = (id: string) => () => ({ id }) as never;

/** A view's field-ref resolver: `"<scope>"."<field>"`, unqualified refs in `entry`. */
export const resolverIn =
  (entry: string) =>
  (ref: AtscriptQueryFieldRef): string => {
    const scope = (ref.type?.() as { id?: string } | undefined)?.id ?? entry;
    return `${tsql.quoteIdentifier(scope)}.${tsql.quoteIdentifier(ref.field)}`;
  };

/** T-SQL's stand-in ORDER BY where an OFFSET or a window needs one and nothing orders the rows. */
const NO_ORDER = " ORDER BY (SELECT NULL)";

/**
 * A small T-SQL dialect: the hooks the SQL Server adapter sets, rendered the
 * way it will render them, so the specs check the shared builders' seams.
 */
export const tsql: SqlDialect = {
  quoteIdentifier: (name) => `"${name.replace(/"/g, '""')}"`,
  quoteTable: (name) => `"${name}"`,
  unlimitedLimit: "",
  stringLiteral: (value) => `N${sqlStringLiteral(value)}`,
  booleanLiteral: (value) => (value ? "1" : "0"),
  toValue: (v) => v ?? null,
  toParam: (v) => v ?? null,
  regex(quotedCol, value) {
    const { pattern } = parseRegexString(value);
    return {
      sql: `${quotedCol} LIKE ? ESCAPE '\\'`,
      params: [regexToLike(pattern, { brackets: true })],
    };
  },
  createViewPrefix: "CREATE OR ALTER VIEW",
  schemaQualified: true,
  conditionalAggregate: "case",
  paging(limit, skip, ordered) {
    let sql = `${ordered ? "" : NO_ORDER} OFFSET ? ROWS`;
    const params: unknown[] = [skip ?? 0];
    if (limit !== undefined) {
      sql += " FETCH NEXT ? ROWS ONLY";
      params.push(limit);
    }
    return { sql, params };
  },
  limitOne: " OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY",
  emptyOrderBy: NO_ORDER,
  readLockHint(lock) {
    const hints = lock.mode === "share" ? ["REPEATABLEREAD", "ROWLOCK"] : ["UPDLOCK", "ROWLOCK"];
    if (lock.wait === "nowait") hints.push("NOWAIT");
    if (lock.wait === "skipLocked") hints.push("READPAST");
    return ` WITH (${hints.join(", ")})`;
  },
  nullTestKey: (expr) => `CASE WHEN ${expr} IS NULL THEN 1 ELSE 0 END`,
  predicateValue: (predicate) => `CASE WHEN ${predicate} THEN 1 ELSE 0 END`,
  truthy: (column) => `${column} = 1`,
  countDistinctColumns(columns, when) {
    const notNull = columns.map((c) => `${c} IS NOT NULL`).join(" AND ");
    const guard = when ? `${when} AND ${notNull}` : notNull;
    return `COUNT(DISTINCT CASE WHEN ${guard} THEN JSON_ARRAY(${columns.join(", ")}) END)`;
  },
  namedDerivedColumns: true,
  aggregateArg(fn, arg, { field, exact }) {
    if ((fn === "min" || fn === "max") && field?.designType === "boolean") {
      return `CAST(${arg} AS TINYINT)`;
    }
    if (fn === "avg") return exact ? `CAST(${arg} AS DECIMAL(38, 6))` : `CAST(${arg} AS FLOAT)`;
    if (fn === "sum" && exact === "long") return `CAST(${arg} AS DECIMAL(38, 0))`;
    return arg;
  },
  aggregateResult(fn, expr, { exact }) {
    return exact && fn !== "count" && fn !== "countDistinct"
      ? `CONVERT(VARCHAR(48), ${expr})`
      : expr;
  },
  inList(quotedCol, values, negated) {
    if (values.length <= 200) return undefined;
    return {
      sql: `${quotedCol} ${negated ? "NOT IN" : "IN"} (SELECT value FROM OPENJSON(?))`,
      params: [JSON.stringify(values)],
    };
  },
};
