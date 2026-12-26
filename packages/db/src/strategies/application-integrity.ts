import { AsyncLocalStorage } from "node:async_hooks";

import type { FilterExpr } from "@uniqu/core";

import { type BaseDbAdapter } from "../base-adapter";
import { DbError, notSupported } from "../db-error";
import { isDbFieldOp } from "../ops";
import { fkMissingEntries, fkRestrictEntry } from "../table/error-utils";
import { UniquSelect } from "../query/uniqu-select";
import type { TableMetadata } from "../table/table-metadata";
import type {
  TCascadeResolver,
  TCascadeTarget,
  TDbForeignKey,
  TFkLookupResolver,
  TFkLookupTarget,
  TWriteTableResolver,
} from "../types";
import { storedValuesFilter } from "../query/normalize-filter";
import { keyString, sameKey } from "../shared/keys";
import { fieldValue } from "../shared/object";
import { containsRelationFilter } from "../query/relation-filter";
import { IntegrityStrategy, type TCascadePin } from "./integrity";

// ── Cascade context ─────────────────────────────────────────────────────

const MAX_CASCADE_DEPTH = 100;

/** Distinct composite keys per foreign-key lookup query. */
const FK_LOOKUP_CHUNK = 500;

/** Rows per pinned-key delete batch (keeps `IN (…)` / `$or` lists bounded). */
const PIN_BATCH = 1000;

interface CascadeContext {
  visited: Set<string>;
  depth: number;
}

const cascadeStorage = new AsyncLocalStorage<CascadeContext>();

/**
 * Integrity strategy for adapters without native FK support (e.g. MongoDB).
 * Validates FK constraints and executes the `onDelete` actions at
 * the application level.
 */
export class ApplicationIntegrity extends IntegrityStrategy {
  /**
   * Validates FK constraints by querying target tables for referenced records.
   * Collects the distinct keys across items, batches them into target-table
   * lookups, and throws FK_VIOLATION if any references are missing. An item
   * with a null or absent key part (a patch that does not name the key)
   * references nothing. A field operation (`$inc` / `$dec` / `$mul`) on a
   * key is refused (`NOT_SUPPORTED`, at the key's path): its result is not
   * known without reading the row.
   */
  async validateForeignKeys(
    items: Array<Record<string, unknown>>,
    meta: Pick<TableMetadata, "foreignKeys">,
    fkLookupResolver: TFkLookupResolver | undefined,
    writeTableResolver: TWriteTableResolver | undefined,
    _partial?: boolean,
    excludeTargetTable?: string | ReadonlySet<string>,
  ): Promise<void> {
    if (!fkLookupResolver) {
      return;
    }

    for (const [, fk] of meta.foreignKeys) {
      // Skip FKs that reference the excluded table (e.g. FROM child → parent during pre-validation)
      if (
        typeof excludeTargetTable === "string"
          ? fk.targetTable === excludeTargetTable
          : excludeTargetTable?.has(fk.targetTable)
      ) {
        continue;
      }

      const lookups = fk.fields.length === 1 ? keyLookup(items, fk) : tupleLookups(items, fk);
      if (lookups.length === 0) {
        continue;
      }

      // Resolve target table — try lookup resolver first, then write resolver as fallback
      let target: TFkLookupTarget | undefined = fkLookupResolver(fk.targetTable);
      if (!target && fk.targetTypeRef && writeTableResolver) {
        const resolved = writeTableResolver(fk.targetTypeRef());
        if (resolved) {
          target = { count: (filter: Record<string, unknown>) => resolved.count({ filter }) };
        }
      }
      if (!target) {
        continue;
      }

      // One count at a time: on MongoDB the checks run in the write's
      // transaction, and a session runs one operation at a time.
      for (const { filter, keys } of lookups) {
        if ((await target.count(filter)) >= keys.length) continue;
        const sample = keys
          .slice(0, 3)
          .map((key) => (Array.isArray(key) ? `(${key.join(", ")})` : String(key)))
          .join(", ");
        const suffix = keys.length > 3 ? `, ... (${keys.length} total)` : "";
        // One entry per FK field.
        throw new DbError(
          "FK_VIOLATION",
          fkMissingEntries(fk.fields, fk.targetTable, `values: ${sample}${suffix}`),
        );
      }
    }
  }

  /**
   * Applies the `onDelete` actions on child tables before deleting parent records.
   * Finds all records matching `filter`, extracts their PK values, then for each
   * child table with a FK pointing to this table:
   * - `restrict`: throws if any children exist
   * - `cascade`: recursively deletes child records
   * - `setNull`: sets FK fields to null
   * - `setDefault`: sets FK fields to their defaults; refused like `restrict`
   *   when the default is a record being deleted
   *
   * When `filter` holds a relational predicate, returns the matched rows
   * PINNED by primary key (see {@link TCascadePin}): the caller deletes those
   * rows, never re-evaluating `filter` on data the cascade just changed (a
   * `$some` over a cascaded child relation would otherwise stop matching and
   * leave the parent behind). Any other filter → `undefined`.
   */
  async cascadeBeforeDelete(
    filter: FilterExpr,
    tableName: string,
    meta: TableMetadata,
    cascadeResolver: TCascadeResolver,
    translateFilter: (f: FilterExpr) => FilterExpr,
    adapter: BaseDbAdapter,
  ): Promise<TCascadePin> {
    const parentCtx = cascadeStorage.getStore();
    const visited = parentCtx?.visited ?? new Set<string>();
    const depth = (parentCtx?.depth ?? 0) + 1;

    if (depth > MAX_CASCADE_DEPTH) {
      throw new DbError("CASCADE_CYCLE", [
        {
          path: tableName,
          message: `Cascade delete aborted: chain exceeded ${MAX_CASCADE_DEPTH} levels, likely caused by a circular or deeply nested cascade relationship`,
        },
      ]);
    }

    const targets = this.references(cascadeResolver(tableName), tableName);
    if (targets.length === 0) {
      return undefined;
    }
    // Only a filter holding a relational predicate can stop matching once
    // the cascade changes the children, so only it is pinned; any other
    // filter is evaluated again by the caller's own delete.
    const pkPhysical = containsRelationFilter(filter)
      ? meta.primaryKeys.map((pk) => meta.physicalPath(pk))
      : undefined;
    if (pkPhysical?.length === 0) {
      // Without a key the rows cannot be pinned, and re-evaluating a
      // relational predicate after the cascade is unsound.
      throw new DbError("REL_FILTER_NOT_SUPPORTED", [
        {
          path: "",
          message:
            "Cannot delete by a relational predicate with application-level cascades: the table has no primary key",
        },
      ]);
    }

    // Ensure PK fields are fetched (needed for record-level cycle detection)
    const neededLogical = new Set<string>();
    for (const t of targets) {
      for (const tf of t.fk.targetFields) {
        neededLogical.add(tf);
      }
    }
    for (const pk of meta.primaryKeys) {
      neededLogical.add(pk);
    }

    // Map logical → physical for the adapter query, then back for FK matching
    const physicalToLogical = new Map<string, string>();
    const physicalFields: string[] = [];
    for (const logical of neededLogical) {
      const physical = meta.physicalPath(logical);
      physicalFields.push(physical);
      physicalToLogical.set(physical, logical);
    }
    const rawRecords = await adapter.findMany({
      filter: translateFilter(filter),
      controls: { $select: new UniquSelect(physicalFields) },
    });
    const pin = pkPhysical ? pinByPrimaryKey(rawRecords, pkPhysical) : undefined;
    if (rawRecords.length === 0) {
      return pin;
    }

    // Map physical column names back to logical for FK matching
    const allRecords = rawRecords.map((r) => {
      const mapped: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(r)) {
        mapped[physicalToLogical.get(key) ?? key] = val;
      }
      return mapped;
    });

    // Record-level cycle detection: skip records already being deleted
    // by an ancestor in the cascade chain (e.g. A1→B1→A1 skips A1).
    // Records in the same table but with different keys proceed normally
    // (e.g. A1→B1→C1→A2 processes A2).
    const pkFields = meta.primaryKeys;
    const addedKeys: string[] = [];
    const records: Array<Record<string, unknown>> = [];
    for (const record of allRecords) {
      const key = this.recordKey(tableName, pkFields, record);
      if (visited.has(key)) {
        continue;
      }
      visited.add(key);
      addedKeys.push(key);
      records.push(record);
    }
    if (records.length === 0) {
      return pin;
    }

    try {
      await cascadeStorage.run({ visited, depth }, async () => {
        // Pass 1: the children that refuse the delete (`refuses`) block it
        // before any side effects. One count at a time, like the FK checks
        // (see validateForeignKeys).
        for (const target of targets) {
          if (!this.refuses(target, records)) {
            continue;
          }
          const childFilter = this.buildCascadeChildFilter(records, target.fk);
          if (!childFilter) {
            continue;
          }
          let count = await target.count(childFilter);
          if (count > 0) {
            // A child the delete removes anyway refuses nothing.
            const removed = this.removedAnyway(
              target,
              targets,
              records,
              tableName === target.childTable ? pkFields : undefined,
            );
            if (removed.length > 0) {
              count -= await target.count({ $and: [childFilter, { $or: removed }] });
            }
          }
          if (count > 0) {
            throw new DbError("CONFLICT", [
              fkRestrictEntry(tableName, {
                referencedBy: target.childTable,
                count,
                fields: target.fk.fields,
              }),
            ]);
          }
        }

        // Pass 2: CASCADE / SET NULL / SET DEFAULT — safe to execute now that RESTRICT passed
        for (const target of targets) {
          const action = target.fk.onDelete;
          if (!action || action === "noAction" || action === "restrict") {
            continue;
          }

          const childFilter = this.buildCascadeChildFilter(records, target.fk);
          if (!childFilter) {
            continue;
          }

          switch (action) {
            case "cascade": {
              await target.deleteMany(childFilter);
              break;
            }
            case "setNull": {
              const nullData: Record<string, unknown> = {};
              for (const f of target.fk.fields) {
                nullData[f] = null;
              }
              await target.updateMany(childFilter, nullData);
              break;
            }
            case "setDefault": {
              await target.updateMany(childFilter, target.defaults?.() ?? {});
              break;
            }
          }
        }
      });
    } finally {
      for (const key of addedKeys) {
        visited.delete(key);
      }
    }
    return pin;
  }

  /**
   * A resolver is set and — when `tableName` is given — some
   * table references `tableName` with an `onDelete` action: a delete from a
   * table nothing references needs no cascade pass (nor its transaction).
   */
  needsCascade(cascadeResolver: TCascadeResolver | undefined, tableName?: string): boolean {
    if (!cascadeResolver) return false;
    return (
      tableName === undefined || this.references(cascadeResolver(tableName), tableName).length > 0
    );
  }

  // ── Mode hooks ───────────────────────────────────────────────────────────

  /**
   * The references to `tableName` a delete acts on, in the order it acts on
   * them: those with an `onDelete` action.
   */
  protected references(targets: TCascadeTarget[], _tableName: string): TCascadeTarget[] {
    return targets.filter((t) => t.fk.onDelete !== undefined);
  }

  /**
   * Whether children of `target` refuse the delete of `records`: `restrict`,
   * or a `setDefault` whose default is a record being deleted.
   */
  protected refuses(target: TCascadeTarget, records: Array<Record<string, unknown>>): boolean {
    return blocksDelete(target, records);
  }

  /**
   * Filters of the children of `target` that the delete of `records` removes
   * anyway, so they refuse nothing: for a `setDefault` key, those another key
   * of the child cascades. `selfKeys`: the primary key of a self-reference.
   */
  protected removedAnyway(
    target: TCascadeTarget,
    targets: TCascadeTarget[],
    records: Array<Record<string, unknown>>,
    _selfKeys?: string[],
  ): Array<Record<string, unknown>> {
    return target.fk.onDelete === "setDefault" ? this.cascaded(target, targets, records) : [];
  }

  /** Filters of the children of `target` that another key of theirs cascades with `records`. */
  protected cascaded(
    target: TCascadeTarget,
    targets: TCascadeTarget[],
    records: Array<Record<string, unknown>>,
  ): Array<Record<string, unknown>> {
    return targets
      .filter((t) => t.childTable === target.childTable && t.fk.onDelete === "cascade")
      .map((t) => this.buildCascadeChildFilter(records, t.fk))
      .filter((f) => f !== undefined);
  }

  // ── Private helpers ──────────────────────────────────────────────────────

  private recordKey(
    tableName: string,
    pkFields: string[],
    record: Record<string, unknown>,
  ): string {
    let key = tableName;
    for (const f of pkFields) {
      const v: unknown = record[f];
      key += `\0${v === null || v === undefined ? "" : String(v as string | number | boolean)}`;
    }
    return key;
  }

  /**
   * Builds a filter for child records whose FK matches the deleted parent's
   * PK values — the stored ones, compared as stored (`storedValuesFilter`).
   */
  protected buildCascadeChildFilter(
    parentRecords: Array<Record<string, unknown>>,
    fk: Pick<TDbForeignKey, "fields" | "targetFields">,
  ): Record<string, unknown> | undefined {
    if (fk.fields.length === 1 && fk.targetFields.length === 1) {
      // Single-field FK: { fkField: { $in: [pk1, pk2, ...] } }
      const pkField = fk.targetFields[0];
      const values = parentRecords
        .map((r) => r[pkField])
        .filter((v) => v !== undefined && v !== null);
      if (values.length === 0) {
        return undefined;
      }
      return storedValuesFilter(
        values.length === 1 ? { [fk.fields[0]]: values[0] } : { [fk.fields[0]]: { $in: values } },
      );
    }

    // Composite FK: { $or: [{ fk1: pk1, fk2: pk2 }, ...] }
    const orFilters: Array<Record<string, unknown>> = [];
    for (const record of parentRecords) {
      const condition: Record<string, unknown> = {};
      let valid = true;
      for (let i = 0; i < fk.fields.length; i++) {
        const val = record[fk.targetFields[i]];
        if (val === undefined || val === null) {
          valid = false;
          break;
        }
        condition[fk.fields[i]] = val;
      }
      if (valid) {
        orFilters.push(condition);
      }
    }
    if (orFilters.length === 0) {
      return undefined;
    }
    return storedValuesFilter(orFilters.length === 1 ? orFilters[0]! : { $or: orFilters });
  }
}

/**
 * Integrity strategy for adapters whose database checks foreign keys but
 * leaves their `onDelete` actions to Atscript DB
 * (`enforcesForeignKeyExistence()` without `supportsNativeForeignKeys()`,
 * e.g. SQL Server): the database refuses a key naming no row
 * (`FK_VIOLATION`) and the delete of a referenced row (`CONFLICT`,
 * `FK_RESTRICT`), as with native foreign keys; the generic layer runs
 * `cascade`, `setNull` and `setDefault` before the delete, in its
 * transaction, never `onUpdate` (the database refuses to change a key in
 * use). Before any of them it counts the direct children the database will
 * refuse — through every other key (`restrict`, `noAction` or none), checked
 * at the end of the DELETE — so a delete they refuse changes nothing. A
 * refusing row further down is counted only when the cascade reaches its
 * table, after the cascades before it: customer ← addresses (cascade),
 * customer ← orders (cascade) ← invoices (restrict) can have deleted the
 * addresses when the invoices refuse. The delete's own transaction undoes
 * that; a caller's transaction it joins (no savepoint) keeps it when the
 * caller catches the refusal and commits.
 */
export class ApplicationCascadeIntegrity extends ApplicationIntegrity {
  /** No look-up: the database checks the references on the write. */
  override async validateForeignKeys(): Promise<void> {
    // No-op: the database refuses a key naming no row
  }

  /**
   * Only a `cascade`, `setNull` or `setDefault` reference needs the pass: a
   * table referenced only by keys without one is one DELETE, which the
   * database refuses while a child exists.
   */
  override needsCascade(
    cascadeResolver: TCascadeResolver | undefined,
    tableName?: string,
  ): boolean {
    if (!cascadeResolver) return false;
    return tableName === undefined || cascadeResolver(tableName).some(({ fk }) => runs(fk));
  }

  /**
   * Every reference (the database refuses one without an action too: NO
   * ACTION), a self-reference last: its cascade deletes, without cascading
   * them again, the rows being deleted that answer another of them, so their
   * other children must be gone first — the database checks each statement
   * at its end. Not covered: a delete that picks a row with children and an
   * ancestor of it but leaves out a row between them (the row goes before
   * its children; refused).
   */
  protected override references(targets: TCascadeTarget[], tableName: string): TCascadeTarget[] {
    return [
      ...targets.filter((t) => t.childTable !== tableName),
      ...targets.filter((t) => t.childTable === tableName),
    ];
  }

  /** Every key the core does not run refuses, as a `setDefault` naming a deleted record does. */
  protected override refuses(
    target: TCascadeTarget,
    records: Array<Record<string, unknown>>,
  ): boolean {
    return !runs(target.fk) || super.refuses(target, records);
  }

  /**
   * The database checks at the end of the DELETE: a child another key of it
   * cascades, or — a self-reference — one of the deleted rows, is gone by then.
   */
  protected override removedAnyway(
    target: TCascadeTarget,
    targets: TCascadeTarget[],
    records: Array<Record<string, unknown>>,
    selfKeys?: string[],
  ): Array<Record<string, unknown>> {
    const removed = this.cascaded(target, targets, records);
    const rows =
      selfKeys &&
      this.buildCascadeChildFilter(records, { fields: selfKeys, targetFields: selfKeys });
    if (rows) removed.push(rows);
    return removed;
  }
}

/** Whether Atscript DB runs `fk`'s `onDelete` action: `cascade`, `setNull` or `setDefault`. */
function runs(fk: TDbForeignKey): boolean {
  return fk.onDelete === "cascade" || fk.onDelete === "setNull" || fk.onDelete === "setDefault";
}

/**
 * Whether children of `target` block the delete of `records`: `restrict`, or
 * a `setDefault` whose default is a record being deleted.
 */
function blocksDelete(target: TCascadeTarget, records: Array<Record<string, unknown>>): boolean {
  const { onDelete, fields, targetFields } = target.fk;
  if (onDelete !== "setDefault") return onDelete === "restrict";
  const defaults = target.defaults?.() ?? {};
  return records.some((record) =>
    fields.every((field, i) => sameKey(defaults[field], record[targetFields[i]!])),
  );
}

/** One count of a target table: it must find a row for each of `keys`. */
interface TKeyLookup {
  filter: Record<string, unknown>;
  /** The distinct keys — a value, or the tuple of a composite key. */
  keys: unknown[];
}

/**
 * `item`'s value of foreign-key field `field`.
 * @throws `NOT_SUPPORTED` at `field` for a field operation, whose result
 *   cannot be checked without reading the row
 */
function keyValue(item: Record<string, unknown>, field: string): unknown {
  const value = fieldValue(item, field);
  if (isDbFieldOp(value)) {
    throw notSupported(
      `Field operations ($inc/$dec/$mul) are not supported on foreign key "${field}": ` +
        `its reference is checked before the write, which cannot know the result — set the value instead`,
      field,
    );
  }
  return value;
}

/** The lookup of a single-field foreign key: `{ target: { $in } }`. */
function keyLookup(items: Array<Record<string, unknown>>, fk: TDbForeignKey): TKeyLookup[] {
  const field = fk.fields[0]!;
  const values = new Set<unknown>();
  for (const item of items) {
    const value = keyValue(item, field);
    if (value !== null && value !== undefined) values.add(value);
  }
  if (values.size === 0) return [];
  const keys = [...values];
  return [{ filter: { [fk.targetFields[0]!]: keys.length === 1 ? keys[0] : { $in: keys } }, keys }];
}

/** The lookups of a composite foreign key: `{ $or: [{ a, b }, …] }` per {@link FK_LOOKUP_CHUNK} tuples. */
function tupleLookups(items: Array<Record<string, unknown>>, fk: TDbForeignKey): TKeyLookup[] {
  const tuples = new Map<string, unknown[]>();
  for (const item of items) {
    const tuple = fk.fields.map((field) => keyValue(item, field));
    if (tuple.some((value) => value === null || value === undefined)) continue;
    tuples.set(JSON.stringify(tuple.map(keyString)), tuple);
  }
  const all = [...tuples.values()];
  const lookups: TKeyLookup[] = [];
  for (let at = 0; at < all.length; at += FK_LOOKUP_CHUNK) {
    const keys = all.slice(at, at + FK_LOOKUP_CHUNK);
    const filters = keys.map((key) =>
      Object.fromEntries(fk.targetFields.map((target, i) => [target, key[i]])),
    );
    lookups.push({ filter: filters.length === 1 ? filters[0]! : { $or: filters }, keys });
  }
  return lookups;
}

/**
 * Adapter-ready filters addressing exactly `rows` by their (physical) primary
 * key, in batches of {@link PIN_BATCH}: `{ pk: { $in } }` for a single key,
 * `{ $or: [{ a, b }, …] }` for a composite one. Values are the raw stored
 * values the adapter returned, so no value formatting is re-applied.
 */
export function pinByPrimaryKey(rows: Array<Record<string, unknown>>, pk: string[]): FilterExpr[] {
  const out: FilterExpr[] = [];
  for (let i = 0; i < rows.length; i += PIN_BATCH) {
    const batch = rows.slice(i, i + PIN_BATCH);
    if (pk.length === 1) {
      const field = pk[0];
      out.push({ [field]: { $in: batch.map((r) => r[field]) } } as FilterExpr);
    } else {
      out.push({
        $or: batch.map((r) => Object.fromEntries(pk.map((f) => [f, r[f]]))),
      } as FilterExpr);
    }
  }
  return out;
}
