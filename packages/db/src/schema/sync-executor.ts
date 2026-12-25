import { DbError } from "../db-error";
import type { AtscriptDbReadable } from "../table/db-readable";
import type { AtscriptDbView } from "../table/db-view";
import { readsThrough } from "../table/view-read-through";
import type { BaseDbAdapter } from "../base-adapter";
import type { DbSpace } from "../table/db-space";
import type { TGenericLogger } from "../logger";
import type {
  TColumnDiff,
  TDbFieldMeta,
  TDbObjectKind,
  TEnsureTableOptions,
  TExistingColumn,
  TReferencingForeignKey,
  TSyncIndexesOptions,
  TTableOptionDiff,
  TForeignKeyChange,
} from "../types";
import type { SyncStore } from "./sync-store";
import { renamedPath, type TUnfinishedRename } from "./unfinished";
import {
  SyncEntry,
  type TSyncDerivedChange,
  type TSyncEntryInit,
  type TSyncEntryStatus,
  type TSyncSkippedWork,
  type TSyncTypeChange,
  isPendingTypeChange,
  isSkippedBySafeMode,
  quoteList,
} from "./sync-entry";
import {
  computeColumnDiff,
  hasDefinitionChanges,
  renameConflictMessage,
  type TColumnDiffOptions,
} from "./column-diff";
import { fkColumns, hasForeignKeyChanges, fkKey } from "./fk-diff";
import type { TForeignKeyDiff } from "./fk-diff";
import type { TTableSnapshot } from "./schema-hash";
import { snapshotToExistingColumns, computeTableHash, computeViewSnapshot } from "./schema-hash";
import {
  walkQueryRefs,
  type AtscriptQueryFieldRef,
  type AtscriptQueryNode,
} from "../query/query-tree";
import {
  applyJsonColumnMigration,
  diffAfterJsonCopy,
  planJsonColumnMigration,
  type TJsonColumnMigration,
} from "./json-column-copy";

// ── Deps ─────────────────────────────────────────────────────────────────

export interface TSyncExecutorDeps {
  logger: TGenericLogger;
  resolveTypeMapper: (adapter: BaseDbAdapter) => (f: TDbFieldMeta) => string;
  /** Records a table rename that ran, at once: the run may still stop anywhere. */
  tableRenamed: (from: string, to: string) => Promise<void>;
}

/**
 * Everything the discovery phase learned about one desired table. Pre-flight
 * validates these facts and the executor applies exactly them — nothing is
 * re-introspected or re-diffed between the two.
 */
export interface TTableFacts {
  readable: AtscriptDbReadable;
  name: string;
  /** Old name when `@db.table.renamed` applies (old name is tracked). */
  pendingRename?: string;
  /** The name the table has in the database right now. */
  dbName: string;
  storedSnapshot: TTableSnapshot | null;
  /** Its column renames that unfinished runs recorded. */
  renames: readonly TUnfinishedRename[];
  /** FK diff against the stored snapshot (absent without a snapshot). */
  fkDiff?: TForeignKeyDiff;
  /**
   * Live columns (Path A). `undefined` when they could not be read before
   * the rename — the executor introspects right after renaming.
   */
  existing?: TExistingColumn[];
  /** Column diff pre-flight approved (absent for a fresh create). */
  diff?: TColumnDiff;
  /**
   * Table-option drift (live options, snapshot fallback) — diffed once here
   * for every existing table; the executor applies exactly this diff.
   */
  optionDiff?: TTableOptionDiff | null;
  /**
   * Whether executing this table drops its physical table — a primary-key
   * rebuild or a {@link willDropRecreate} drop-and-recreate. The removed
   * tables that still reference it are dropped right before it.
   */
  dropsTable: boolean;
  /** Plan entry (status/columns/FK changes), as `plan()` reports it. */
  planEntry: TSyncEntryInit;
  /**
   * Only probed when the primary-key set changes: `true`/`false`, or
   * `"unknown"` when the adapter cannot tell (base `hasRows` default under a
   * pending rename).
   */
  populated?: boolean | "unknown";
  /**
   * Only probed for a populated table whose key changes: the rows the new key
   * columns cannot hold as a primary key (NULLs and duplicates, see
   * `countKeyViolations`); `undefined` when the adapter cannot count them or
   * a new key column is added in the same run.
   */
  keyViolations?: number;
  /**
   * Live inbound FKs — probed only when the run drops the physical table
   * (`dropsTable`; the drop-and-recreate half only when a removed table
   * could block it) or changes the type of a column; `undefined` when not
   * probed or when the adapter cannot introspect them.
   */
  inboundFks?: TReferencingForeignKey[];
  /**
   * The live inbound FKs over a column whose type this run changes — an
   * engine refuses the change while such a constraint is in
   * place. Those of removed tables are dropped right before this table,
   * those a child no longer declares before the walk (`execute()` step 2b).
   */
  retypedInboundFks?: TReferencingForeignKey[];
  /** Safe mode only: the type changes {@link deferRetainedRetypes} held back. */
  deferredRetypes?: TSyncTypeChange[];
  /** Physical object kind under `dbName` (`undefined` = absent or not introspectable). */
  objectKind?: TDbObjectKind;
  /** The data migration from the ≤ 0.1.154 union layout (Path A). */
  jsonMigration?: TJsonColumnMigration;
}

/** Per-table execution options computed by the discovery phase. */
export interface TTableExecOptions {
  /**
   * Members of the foreign-key cycle this table belongs to. Inline FKs to
   * them are omitted from CREATE TABLE and `syncForeignKeys` is skipped here —
   * {@link executeDeferredForeignKeys} runs it once every member exists.
   */
  deferForeignKeysTo?: ReadonlySet<string>;
  /** Tables this one's DDL waits for (informational → `entry.dependsOn`). */
  dependsOn?: string[];
  /**
   * Foreign keys `SchemaSync.execute()` dropped on this table before the walk
   * (its live FKs to a key-changing parent) — named by the error entry when
   * a statement fails before `syncForeignKeys` re-adds them.
   */
  preDroppedFks?: string[];
  /**
   * Leave the index / foreign-key work (and `afterSyncTable`) to a later
   * {@link executeTableConstraints} call: the table's remaining work is handed
   * here. Set when `beforeConstraints` data steps run in between.
   */
  deferConstraints?: (work: TDeferredConstraints) => void;
}

/**
 * A table whose index / foreign-key work was deferred by
 * {@link TTableExecOptions.deferConstraints}: what
 * {@link executeTableConstraints} needs to finish it.
 */
export interface TDeferredConstraints {
  facts: TTableFacts;
  exec: TTableExecOptions;
  /** FK keys dropped before this point — named by an error entry. */
  droppedFks: string[];
}

// ── View definition change check ─────────────────────────────────────────

/** Checks if a tracked view's definition changed since the last stored snapshot. */
export async function viewDefinitionChanged(
  view: AtscriptDbView,
  store: SyncStore,
): Promise<boolean> {
  const storedSnapshot = await store.readTableSnapshot(view.tableName, true);
  if (!storedSnapshot) {
    return false;
  }
  const currentHash = computeTableHash(computeViewSnapshot(view));
  return computeTableHash(storedSnapshot) !== currentHash;
}

// ── Plan entry ───────────────────────────────────────────────────────────

/**
 * The plan entry of one table as `plan()` reports it (and as `run()` reports
 * an entry that issues no DDL): the discovery entry plus `dependsOn`, the
 * key change, and — in safe mode — the destructive parts hidden except the
 * skipped ones, which are pending and shown as skipped.
 */
export function planTableInit(
  facts: TTableFacts,
  safe: boolean,
  dependsOn: string[] | undefined,
): TSyncEntryInit {
  const init: TSyncEntryInit = { ...facts.planEntry, dependsOn };
  const skipped = safe ? safeModeSkips(facts) : [];
  const pk = facts.diff?.primaryKeyChanged;
  if (pk) {
    init.pkChange = { from: pk.from, to: pk.to, rebuild: !skipped.includes("pk-rebuild") };
    if (facts.populated === true) init.pkChange.populated = true;
  }
  if (!safe) {
    return init;
  }
  const diff = afterJsonCopy(facts);
  return {
    ...init,
    ...(diff && describeNullableDefaults(diff)),
    columnsToDrop: skipped.includes("drop-columns") ? init.columnsToDrop : [],
    typeChanges: skipped.includes("recreate")
      ? init.typeChanges
      : [...(facts.diff ? describeTypeChanges(facts.diff) : []), ...(facts.deferredRetypes ?? [])],
    derivedChanges: skipped.includes("derived") ? init.derivedChanges : [],
    skipped: skipped.length > 0 ? skipped : undefined,
    recreated: false,
  };
}

// ── Shared rules (plan and executor) ─────────────────────────────────────

/**
 * How a type change is applied on this table, in the executor's order:
 * `@db.sync.method "drop"` drop-and-recreate, `"recreate"` with data copy,
 * in-place modification (MySQL `MODIFY COLUMN`), or not at all (`"none"` —
 * an `error` entry, see {@link typeChangeErrors}).
 */
export function typeChangeStrategy(
  readable: AtscriptDbReadable,
  diff: TColumnDiff,
): "drop" | "recreate" | "modify" | "none" {
  const adapter = readable.dbAdapter;
  if (willDropRecreate(readable, diff, undefined)) {
    return "drop";
  }
  if (readable.syncMethod === "recreate" && adapter.recreateTable) {
    return "recreate";
  }
  // A key change on an adapter without `rebuildPrimaryKey` recreates the
  // table anyway (with its rows) — the type change rides along.
  if (diff.primaryKeyChanged && !adapter.rebuildPrimaryKey && adapter.recreateTable) {
    return "recreate";
  }
  if (adapter.supportsColumnModify && adapter.syncColumns) {
    return "modify";
  }
  return "none";
}

/**
 * The error messages of a type change the adapter cannot apply (strategy
 * `"none"`), one per column: either no `@db.sync.method` is declared, or the
 * declared one needs a primitive this adapter lacks.
 */
export function typeChangeErrors(readable: AtscriptDbReadable, diff: TColumnDiff): string[] {
  const method = readable.syncMethod;
  const advice = method
    ? `@db.sync.method "${method}" is declared but the adapter has no ${method === "recreate" ? "recreateTable" : "dropTable"} — migrate manually.`
    : `Add @db.sync.method "recreate" or "drop", or migrate manually.`;
  return diff.typeChanged.map(
    (tc) =>
      `Type change on ${readable.tableName}.${tc.field.physicalName} ` +
      `(${tc.existingType} → ${tc.field.designType}). ${advice}`,
  );
}

/** A derived-column rebuild on an adapter without `dropColumns` / `syncColumns`. */
export function derivedRebuildUnsupported(name: string, columns: readonly string[]): string {
  return `Derived column${columns.length === 1 ? "" : "s"} ${quoteList(columns)} of "${name}" changed but the adapter cannot drop and re-add columns. Migrate manually and re-run.`;
}

/** `(a, b → c)` — the key change as the messages print it. */
export function pkLabel(change: { from: string[]; to: string[] }): string {
  return `(${change.from.join(", ")} → ${change.to.join(", ")})`;
}

/** A key rebuild on an adapter with neither `rebuildPrimaryKey` nor `recreateTable`. */
export function pkRebuildUnsupported(
  name: string,
  change: { from: string[]; to: string[] },
): string {
  return `Primary key of "${name}" changed ${pkLabel(change)} but the adapter cannot rebuild primary keys. Migrate manually and re-run.`;
}

/** A nullable, default or collation change on an adapter that can neither alter a column nor rebuild the table. */
export function definitionChangeUnsupported(name: string, diff: TColumnDiff): string {
  const columns = [
    ...diff.nullableChanged,
    ...diff.defaultChanged,
    ...(diff.collationChanged ?? []),
  ];
  return `Nullable, default or collation of ${quoteList([...new Set(columns.map((c) => c.field.physicalName))])} in "${name}" changed but the adapter cannot alter columns or rebuild the table. Migrate manually and re-run.`;
}

/**
 * Why the adapter cannot bring the foreign keys of an existing table to
 * the model, if so: it has none of the primitives, or none to drop the old
 * one. An adapter whose database holds no foreign keys
 * (`enforcesForeignKeyExistence()` false) has nothing to bring.
 */
export function foreignKeysUnsupported(facts: TTableFacts): string | undefined {
  const { fkDiff, name } = facts;
  const adapter = facts.readable.dbAdapter;
  if (!fkDiff || !adapter.enforcesForeignKeyExistence() || fkChangeRecreates(facts)) {
    return undefined;
  }
  const cannot = !adapter.syncForeignKeys
    ? "add foreign keys to an existing table"
    : fkDiff.changed.length > 0 && !adapter.dropForeignKeys
      ? "drop the old ones"
      : undefined;
  return (
    cannot &&
    `Foreign keys of "${name}" changed but the adapter cannot ${cannot}. Migrate manually and re-run.`
  );
}

// ── Table sync ───────────────────────────────────────────────────────────

/**
 * Applies one table's discovered facts: rename → column ops (Path A live
 * introspection, Path B snapshot diff, Path C schema-less) → table options →
 * indexes / foreign keys / `afterSyncTable`. Never called for an entry the
 * plan already marks `error` (`SchemaSync.execute()` reports the plan entry
 * for those without DDL).
 *
 * A statement the engine refuses anywhere in those phases
 * becomes an `error` entry — the plan entry plus `<phase> failed on <table>:
 * <cause>` — and the run goes on with the next table. The entry names the
 * foreign keys already dropped ahead of the failure (by `execute()` step 2
 * for a key-changing parent, or by Path A before the column ops): they stay
 * gone until the next run's `syncForeignKeys` re-adds the ones the model
 * still wants. `renamedFrom` on that entry is set only when the rename ran.
 */
export async function executeSyncTable(
  facts: TTableFacts,
  safe: boolean,
  deps: TSyncExecutorDeps,
  exec: TTableExecOptions,
): Promise<SyncEntry> {
  const { readable, name, storedSnapshot, fkDiff } = facts;
  const adapter = readable.dbAdapter;

  const init: TSyncEntryInit = {
    name,
    status: "in-sync",
    syncMethod: readable.syncMethod,
    dependsOn: exec.dependsOn,
  };
  // Foreign keys that `syncForeignKeys` adds after the indexes instead of CREATE
  // TABLE: those to a cycle, those to the table itself (they may point at a unique
  // field, whose index does not exist before), and all of them when the constraints
  // wait for data steps.
  const later = new Set(exec.deferForeignKeysTo);
  if (adapter.syncForeignKeys) {
    for (const { targetTable } of readable.foreignKeys.values()) {
      if (exec.deferConstraints || targetTable === readable.tableName) later.add(targetTable);
    }
  }
  const ensureOpts: TEnsureTableOptions | undefined =
    later.size > 0 ? { deferForeignKeysTo: later } : undefined;
  /** FK keys dropped before the statement that failed — named by the error entry. */
  const droppedFks: string[] = [...(exec.preDroppedFks ?? [])];
  let phase = "Rename";

  try {
    if (facts.pendingRename && adapter.renameTable) {
      await adapter.renameTable(facts.pendingRename);
      init.renamedFrom = facts.pendingRename;
      init.status = "alter";
      await deps.tableRenamed(facts.pendingRename, name);
    }

    phase = "Column sync";
    const hasFkChanges = fkDiff ? hasForeignKeyChanges(fkDiff) : false;
    if (adapter.getExistingColumns && adapter.syncColumns) {
      // Path A: Live introspection (SQLite, MySQL, PostgreSQL). Discovery read
      // the columns under the table's current name; when it could not (pending
      // rename the adapter cannot introspect by name), read them now.
      const existing = facts.existing ?? (await adapter.getExistingColumns());
      if (existing.length === 0 && !init.renamedFrom) {
        await adapter.ensureTable(ensureOpts);
        init.status = "create";
      } else if (existing.length > 0) {
        let diff =
          facts.diff ??
          computeColumnDiff(
            readable.columnDescriptors,
            existing,
            adapter.typeMapper?.bind(adapter),
            columnDiffOptions(adapter, storedSnapshot, facts.renames),
          );
        // Values of the ≤ 0.1.154 union layout move first — before any
        // recreate, type change or drop could lose the old column.
        const migration =
          facts.jsonMigration ?? planJsonColumnMigration(readable, diff, storedSnapshot);
        if (migration.errors.length > 0) {
          throw new Error(migration.errors.join(" "));
        }
        if (migration.copies.length > 0 || migration.jsonify.length > 0) {
          phase = "JSON column copy";
          const applied = await applyJsonColumnMigration(adapter, migration, diff);
          diff = applied.diff;
          Object.assign(init, describeJsonMigration(migration));
          if (applied.added.length > 0) init.columnsAdded = applied.added;
          init.status = "alter";
          phase = "Column sync";
        }
        // FK changes on adapters without syncForeignKeys (SQLite) require table recreation
        const fkSkipped = fkChangeRecreates(facts) && leavesRebuildOut(safe, diff);
        if (fkSkipped) {
          markSkipped(init, "foreign-keys");
          deps.logger.warn?.(
            `[schema-sync] Foreign-key change on "${name}" — skipped (safe mode): it rebuilds the table, which would drop ${quoteList(diff.removed.map((c) => c.name))}`,
          );
        }
        if (fkChangeRecreates(facts) && !fkSkipped) {
          await recreateWithColumns(readable, diff, init);
          if (diff.removed.length > 0) init.columnsDropped = diff.removed.map((c) => c.name);
          if (diff.primaryKeyChanged) {
            // The recreated table already carries the new key.
            init.pkChange = { ...diff.primaryKeyChanged, rebuild: true };
          }
        } else {
          // Drop stale/changed FKs before column ops (MySQL/PG) to unblock
          // ALTERs. Parents run before children (topological order), so a
          // parent's key change is never blocked by a child later in the run.
          if (hasFkChanges && fkDiff && !fkSkipped && adapter.dropForeignKeys) {
            const keysToDrop = [
              ...fkDiff.removed.map((fk) => fkKey(fk.fields)),
              ...fkDiff.changed.map((fk) => fkKey(fkColumns(fk.desired).fields)),
            ];
            if (keysToDrop.length > 0) {
              // Those to a key-changing parent are gone already (`preDroppedFks`)
              const fresh = keysToDrop.filter((key) => !droppedFks.includes(key));
              if (fresh.length > 0) {
                await adapter.dropForeignKeys(fresh);
                droppedFks.push(...fresh);
              }
              init.status = "alter";
            }
          }
          await applyColumnDiff(adapter, readable, diff, init, safe, deps.logger, ensureOpts);
        }
      }
    } else if (adapter.syncColumns) {
      // Path B: Snapshot-based diffing (MongoDB)
      if (!storedSnapshot || facts.planEntry.status === "create") {
        // First sync, no prior snapshot or no table — just ensure table exists
        const existed = adapter.tableExists ? await adapter.tableExists() : false;
        await adapter.ensureTable(ensureOpts);
        if (!existed) {
          init.status = "create";
        }
      } else {
        const diff =
          facts.diff ?? snapshotDiff(facts, storedSnapshot, deps.resolveTypeMapper(adapter));
        await applyColumnDiff(adapter, readable, diff, init, safe, deps.logger, ensureOpts);
      }
    } else {
      // Path C: Truly schema-less, no syncColumns
      const existed = adapter.tableExists ? await adapter.tableExists() : true;
      if (!init.recreated) {
        await adapter.ensureTable(ensureOpts);
        if (!existed) {
          init.status = "create";
        }
      }
    }

    // Type changes safe mode holds back for a removed table it keeps
    // (`deferRetainedRetypes`): pending, reported like the plan reports them.
    if (facts.deferredRetypes && init.status !== "error" && init.status !== "create") {
      init.typeChanges = [...(init.typeChanges ?? []), ...facts.deferredRetypes];
      markSkipped(init, "retype");
      init.status = "alter";
      for (const tc of facts.deferredRetypes) {
        deps.logger.warn?.(
          `[schema-sync] Type change on "${name}.${tc.column}" (${tc.fromType} → ${tc.toType}) — skipped (safe mode): it waits for the removed ${quoteList(tc.waitsFor!)}, kept by safe mode, which the next run without safe drops first`,
        );
      }
    }

    // Foreign-key changes — applied above (dropped before the column ops,
    // or carried by the recreate) and below (`syncForeignKeys` adds the
    // missing ones). Recorded here so the run entry reports them like the
    // plan, and an add-only change is `alter` there too.
    if (hasFkChanges && fkDiff && init.status !== "create" && init.status !== "error") {
      Object.assign(init, describeForeignKeyChanges(fkDiff));
      init.status = "alter";
    }

    // Apply the table option drift discovery diffed (unified across all paths)
    phase = "Table option sync";
    const optionDiff = facts.optionDiff;
    if (
      init.status !== "create" &&
      !init.recreated &&
      init.status !== "error" &&
      optionDiff &&
      optionDiff.changed.length > 0
    ) {
      init.optionChanges = optionDiff.changed;
      const inPlace = optionDiff.changed.filter(
        (c) => !c.destructive && !(safe && isSkippedBySafeMode(c)),
      );

      // Applied in place (e.g., MySQL ALTER TABLE ENGINE=X)
      if (inPlace.length > 0 && adapter.applyTableOptions) {
        await adapter.applyTableOptions(inPlace);
        init.status = "alter";
      }

      if (safe) {
        // What safe mode leaves out stays pending.
        if (optionDiff.changed.some(isSkippedBySafeMode)) {
          init.status = "alter";
          markSkipped(init, "table-options");
        }
      } else if (optionDiff.changed.some((c) => c.destructive)) {
        // Destructive changes require recreation
        if (willDropRecreate(readable, undefined, optionDiff)) {
          deps.logger.warn?.(
            `[schema-sync] Destructive table option change on "${name}" — dropping and recreating`,
          );
          await dropAndRecreate(adapter, init, name, ensureOpts);
        } else if (readable.syncMethod === "recreate" && adapter.recreateTable) {
          deps.logger.warn?.(
            `[schema-sync] Destructive table option change on "${name}" — recreating with data preservation`,
          );
          await adapter.recreateTable();
          init.status = "alter";
          init.recreated = true;
        }
      }
    }

    // Reported as `plan()` reports it (`planTableInit`)
    if (init.pkChange && facts.populated === true) {
      init.pkChange.populated = true;
    }

    // The executor's defensive copies of the plan rules (see `applyColumnDiff`)
    // can still error the entry: no index/FK work on it then.
    if (init.status === "error") {
      return new SyncEntry(init);
    }

    if (exec.deferConstraints) {
      exec.deferConstraints({ facts, exec, droppedFks });
      return new SyncEntry(init);
    }
    phase = "Index/FK sync";
    await applyTableConstraints(facts, init, exec);
  } catch (error) {
    return tableStepFailed(error, phase, { facts, exec, droppedFks }, init, safe, deps);
  }

  return new SyncEntry(init);
}

/**
 * Indexes, foreign keys and `afterSyncTable` of one table — the tail of
 * {@link executeSyncTable}. DDL here can fail on data conflicts (e.g.
 * CREATE UNIQUE INDEX over duplicate rows).
 */
async function applyTableConstraints(
  facts: TTableFacts,
  init: TSyncEntryInit,
  exec: TTableExecOptions,
): Promise<void> {
  const adapter = facts.readable.dbAdapter;
  const indexChanges = await adapter.syncIndexes(keptIndexes(init));
  // Reported (and `alter`) on a table that already existed as it is: a
  // created or recreated table's indexes are part of that.
  if (
    Array.isArray(indexChanges) &&
    indexChanges.length > 0 &&
    init.status !== "create" &&
    !init.recreated
  ) {
    init.indexChanges = indexChanges;
    init.status = "alter";
  }
  // Cycle members add their FKs in the deferred pass, once every member exists
  // (a deferred-constraints pass runs after every table, so it adds them here).
  if (adapter.syncForeignKeys && (!exec.deferForeignKeysTo || exec.deferConstraints)) {
    const fkChanges = await adapter.syncForeignKeys();
    if (
      init.status !== "create" &&
      !init.recreated &&
      mergeLiveForeignKeyChanges(init, fkChanges)
    ) {
      init.status = "alter";
    }
  }
  // Post-sync finalization (e.g., reset identity sequences after data migration)
  if (adapter.afterSyncTable) {
    await adapter.afterSyncTable();
  }
}

/**
 * Finishes a table whose constraints {@link executeSyncTable} deferred
 * (`beforeConstraints` data steps ran in between). A failure
 * turns the entry into an error entry, like the same failure inside
 * `executeSyncTable`.
 */
export async function executeTableConstraints(
  entry: SyncEntry,
  work: TDeferredConstraints,
  safe: boolean,
  deps: TSyncExecutorDeps,
): Promise<SyncEntry> {
  if (entry.status === "error") return entry;
  const init = entry.toInit();
  try {
    await applyTableConstraints(work.facts, init, work.exec);
  } catch (error) {
    return tableStepFailed(error, "Index/FK sync", work, init, safe, deps);
  }
  return new SyncEntry(init);
}

/**
 * The text of a failed table step: `error`'s message, then — for a `DbError`
 * of several entries — each entry that adds something,
 * `; `-separated, as `<message>: <details>` when it has details: e.g. the
 * index failures collected before contention ended the batch (their engine
 * text is in `details`). An entry whose message is empty, the error's own or
 * an earlier entry's is left out — details and all (a composite-key `UNIQUE`
 * carries one entry per field, all with the same sentence); a single-entry
 * error reads as before.
 */
function failureReason(error: unknown): string {
  const message = (error as Error).message;
  if (!(error instanceof DbError) || error.errors.length < 2) return message;
  const seen = new Set([message]);
  const parts = [message];
  for (const entry of error.errors) {
    if (!entry.message || seen.has(entry.message)) continue;
    seen.add(entry.message);
    parts.push(entry.details ? `${entry.message}: ${entry.details}` : entry.message);
  }
  return parts.join("; ");
}

/** The error entry of a table step that failed in `phase`. */
function tableStepFailed(
  error: unknown,
  phase: string,
  { facts, exec, droppedFks }: TDeferredConstraints,
  init: TSyncEntryInit,
  safe: boolean,
  deps: TSyncExecutorDeps,
): SyncEntry {
  const dropped =
    droppedFks.length > 0
      ? ` Dropped foreign keys before the failure: ${droppedFks.join(", ")} — the ones still in the model are re-added by the next run's syncForeignKeys.`
      : "";
  const reason = failureReason(error);
  // Engine messages (PostgreSQL, MySQL) end without a period — keep the note a separate sentence.
  const sep = dropped && !/[.!?]$/.test(reason) ? "." : "";
  const msg = `${phase} failed on ${facts.name}: ${reason}${sep}${dropped}`;
  deps.logger.error?.(`[schema-sync] ${msg}`);
  const planned = planTableInit(facts, safe, exec.dependsOn);
  return new SyncEntry({
    ...planned,
    status: "error",
    errors: [...(planned.errors ?? []), msg],
    renamedFrom: init.renamedFrom,
    recreated: false,
  });
}

/**
 * Deferred foreign-key pass for the members of a foreign-key cycle: runs
 * `syncForeignKeys()` (which adds every FK missing from the live table) now
 * that all members exist. A failure turns the table's entry into an error
 * entry — the run continues and the hash is withheld.
 */
export async function executeDeferredForeignKeys(
  readable: AtscriptDbReadable,
  entry: SyncEntry,
  deps: TSyncExecutorDeps,
): Promise<SyncEntry> {
  const adapter = readable.dbAdapter;
  if (!adapter.syncForeignKeys || entry.status === "error") {
    return entry;
  }
  try {
    const fkChanges = await adapter.syncForeignKeys();
    if (entry.status === "create" || entry.recreated) {
      return entry;
    }
    const init = entry.toInit();
    return mergeLiveForeignKeyChanges(init, fkChanges)
      ? new SyncEntry({ ...init, status: "alter" })
      : entry;
  } catch (error) {
    const msg = `FK sync failed on ${readable.tableName}: ${(error as Error).message}`;
    deps.logger.error?.(`[schema-sync] ${msg}`);
    return entry.withError(msg);
  }
}

// ── View sync ────────────────────────────────────────────────────────────

export interface TViewSyncPlan {
  isRenamed: boolean;
  definitionChanged: boolean;
  /**
   * What this view reads (directly) that the run changes under it — managed
   * views it drops and recreates, and tables it rebuilds or
   * retypes ({@link rebuiltUnderViews}): the view is recreated with them, its
   * own definition unchanged. Set by `SchemaSync` after every view's plan is
   * known.
   */
  upstreamRecreated?: string[];
}

/** Whether a plan drops and recreates the view (its own change, or an upstream's). */
export function viewRecreated(plan: TViewSyncPlan): boolean {
  return plan.definitionChanged || (plan.upstreamRecreated?.length ?? 0) > 0;
}

/**
 * Determines whether a view's predecessor (on rename) or stale definition
 * must be dropped. A view read through its entry table has no object of its
 * own, but its snapshot records that (`readThrough`): when an adapter changes
 * sides over a kept store, the change drops the stale object by name (or
 * creates the native one).
 */
export async function planViewSync(
  view: AtscriptDbView,
  trackedNames: Set<string>,
  store: SyncStore,
): Promise<TViewSyncPlan> {
  const isRenamed = !!(view.renamedFrom && trackedNames.has(view.renamedFrom));
  const definitionChanged =
    !isRenamed && trackedNames.has(view.tableName) && (await viewDefinitionChanged(view, store));
  return { isRenamed, definitionChanged };
}

/** Drops the stale view a plan identified (in its `@db.schema`) — views don't support ALTER VIEW. */
export async function dropOutdatedView(
  view: AtscriptDbView,
  plan: TViewSyncPlan,
  space: DbSpace,
): Promise<void> {
  if (plan.isRenamed) {
    await space.dropViewByName(view.renamedFrom!, view.schema);
  } else if (viewRecreated(plan)) {
    await space.dropViewByName(view.tableName, view.schema);
  }
}

/** Status a managed view's entry gets for a given plan. */
export function viewPlanStatus(
  view: AtscriptDbView,
  plan: TViewSyncPlan,
  trackedNames: Set<string>,
): TSyncEntryStatus {
  if (plan.isRenamed || viewRecreated(plan)) {
    return "alter";
  }
  // Read through its entry table: nothing to create
  return trackedNames.has(view.tableName) || readsThrough(view) ? "in-sync" : "create";
}

/**
 * Creates (or recreates) a managed view. The stale/renamed predecessor was
 * dropped by `SchemaSync.execute()` before the table ops; `planned` is the
 * entry discovery computed for it and is returned as the run entry.
 */
export async function executeSyncView(
  view: AtscriptDbView,
  planned: SyncEntry,
): Promise<SyncEntry> {
  await view.dbAdapter.ensureTable();
  return planned;
}

// ── Column diff application (shared by Path A and Path B) ────────────────

/** The plan-shaped summary of a diff's derived-column rebuilds (`entry.derivedChanges`). */
export function describeDerivedChanges(diff: TColumnDiff): TSyncDerivedChange[] {
  return (diff.derivedChanged ?? []).map((dc) => ({
    column: dc.field.physicalName,
    reason: dc.reason,
    derived: dc.field.derived !== undefined,
  }));
}

/** The {@link computeColumnDiff} options for a table of `adapter`. */
export function columnDiffOptions(
  adapter: BaseDbAdapter,
  snapshot: TTableSnapshot | null | undefined,
  renames?: readonly TUnfinishedRename[],
): TColumnDiffOptions {
  return {
    snapshot,
    renames,
    nativeDefaultFns: adapter.nativeDefaultFns(),
    reportedDefault: adapter.reportedDefault?.bind(adapter),
    columnCollation: adapter.columnCollation?.bind(adapter),
  };
}

/**
 * The column diff of an adapter without introspection: `snapshot` says what
 * the table was after the last sync that finished it. The renames of runs
 * that did not come first, in their order, as nobody knows which rows have
 * which name; a rename leaves the rows it is done for as they are.
 */
export function snapshotDiff(
  { readable, renames }: Pick<TTableFacts, "readable" | "renames">,
  snapshot: TTableSnapshot,
  typeMapper: (field: TDbFieldMeta) => string,
): TColumnDiff {
  const due = renames.filter((r) => !r.done);
  const diff = computeColumnDiff(
    readable.columnDescriptors,
    snapshotToExistingColumns(snapshot, readable).map((c) => ({
      ...c,
      name: renamedPath(c.name, due),
    })),
    typeMapper,
    columnDiffOptions(readable.dbAdapter, snapshot, renames),
  );
  const again = due.map(({ from, to }) => ({
    field:
      readable.columnDescriptors.find((f) => f.physicalName === to) ??
      ({ path: to, physicalName: to } as TDbFieldMeta),
    oldName: from,
  }));
  return { ...diff, renamed: [...again, ...diff.renamed] };
}

/** Those of the columns `names` that the model has, each once. */
function ownColumns(readable: AtscriptDbReadable, names?: string[]): string[] | undefined {
  const own = new Set(readable.columnDescriptors.map((f) => f.physicalName));
  return names && [...new Set(names)].filter((name) => own.has(name));
}

/** The renames of `diff` to a name the model has — not one that only repeats an unfinished run's. */
export function modelRenames(
  diff: TColumnDiff,
  readable: AtscriptDbReadable,
): Array<{ from: string; to: string }> {
  return diff.renamed
    .filter((r) => readable.columnDescriptors.includes(r.field))
    .map((r) => ({ from: r.oldName, to: r.field.physicalName }));
}

/** The plan-shaped summary of one type change (an `entry.typeChanges` item). */
function describeTypeChange(tc: TColumnDiff["typeChanged"][number]): TSyncTypeChange {
  return { column: tc.field.physicalName, fromType: tc.existingType, toType: tc.field.designType };
}

/** The plan-shaped summary of a diff's type changes (`entry.typeChanges`). */
export function describeTypeChanges(diff: TColumnDiff): TSyncTypeChange[] {
  return diff.typeChanged.map(describeTypeChange);
}

/**
 * Whether the run drops and recreates this table's physical table — the two
 * `dropAndRecreate` sites: a `@db.sync.method "drop"` type change (`diff`),
 * or a destructive table-option change (`optionDiff`) on a table that does
 * not resolve it with `@db.sync.method "recreate"` (PostgreSQL / MySQL
 * `recreateTable` handle inbound FKs themselves, so `'recreate'` is not a
 * trigger). Both need `dropTable`. One predicate for discovery (which
 * schedules the removed tables that block the drop right before it — both
 * halves are covered) and for the executor, whose two sites
 * each pass the half they decide and perform the drop — or, in safe mode,
 * record it as skipped — so they cannot drift.
 */
export function willDropRecreate(
  readable: AtscriptDbReadable,
  diff: TColumnDiff | undefined,
  optionDiff: TTableOptionDiff | null | undefined,
): boolean {
  const adapter = readable.dbAdapter;
  if (!adapter.dropTable) {
    return false;
  }
  if (readable.syncMethod === "drop" && (diff?.typeChanged.length ?? 0) > 0) {
    return true;
  }
  return (
    (optionDiff?.changed.some((c) => c.destructive) ?? false) &&
    !(readable.syncMethod === "recreate" && !!adapter.recreateTable)
  );
}

/**
 * The column diff the executor applies after the table's JSON column copy —
 * its targets' NOT NULL and defaults deferred (see {@link diffAfterJsonCopy}).
 */
function afterJsonCopy(facts: TTableFacts): TColumnDiff | undefined {
  return facts.diff && facts.jsonMigration
    ? diffAfterJsonCopy(facts.jsonMigration, facts.diff)
    : facts.diff;
}

/** Records work safe mode skipped on the entry (see `SyncEntry.skipped`). */
function markSkipped(init: TSyncEntryInit, kind: TSyncSkippedWork): void {
  init.skipped = [...(init.skipped ?? []), kind];
}

/**
 * Whether an FK change recreates this table (even in safe mode, carrying
 * every other change of it): a live-introspected adapter without
 * `syncForeignKeys` (SQLite) — the executor's Path A rule. MongoDB keeps its
 * foreign keys in the generic layer and rebuilds nothing. One rule for the
 * plan, the index prediction, the view cascade and safe mode.
 */
export function fkChangeRecreates(facts: TTableFacts): boolean {
  const adapter = facts.readable.dbAdapter;
  return (
    !!facts.fkDiff &&
    hasForeignKeyChanges(facts.fkDiff) &&
    !adapter.syncForeignKeys &&
    !!adapter.recreateTable &&
    !!adapter.getExistingColumns &&
    !!adapter.syncColumns
  );
}

/**
 * Whether safe mode leaves a rebuild of the table out: the rebuilt table has
 * the columns of the model only, so those of removed fields would be lost.
 */
function leavesRebuildOut(safe: boolean, diff: TColumnDiff | undefined): boolean {
  return safe && !!diff && diff.removed.length > 0;
}

/**
 * Whether the run (without safe mode) recreates this existing table — an FK
 * change that does ({@link fkChangeRecreates}), a `'drop'` / `'recreate'` type change,
 * nullable / default DDL through `recreateTable`, or a key rebuild without
 * `rebuildPrimaryKey`. The plan predicts no index work for such a table: the
 * recreate rebuilds every index.
 */
export function runRecreatesTable(facts: TTableFacts, safe = false): boolean {
  const { readable } = facts;
  const adapter = readable.dbAdapter;
  if (!adapter.recreateTable) {
    return false;
  }
  const diff = facts.diff;
  if (leavesRebuildOut(safe, diff)) {
    return false;
  }
  if (fkChangeRecreates(facts)) {
    return true;
  }
  if (!diff) {
    return false;
  }
  if (diff.typeChanged.length > 0) {
    const strategy = typeChangeStrategy(readable, diff);
    if (strategy === "recreate" || (strategy === "drop" && !safe)) {
      return true;
    }
  }
  // Safe mode skips the other recreates (see `safeModeSkips`)
  if (safe) {
    return false;
  }
  if (hasDefinitionChanges(diff) && !adapter.supportsColumnModify && !!adapter.getExistingColumns) {
    return true;
  }
  return !!diff.primaryKeyChanged && !adapter.rebuildPrimaryKey;
}

/**
 * What the run rebuilds of this existing table under the managed views that
 * read it. PostgreSQL refuses a DROP TABLE under any dependent view, an
 * ALTER COLUMN TYPE or DROP COLUMN only under a view reading that column,
 * and sync never CASCADEs — so the views in the way are recreated with the
 * table (dropped before the table ops, created after them):
 * - `"table"` — the run drops the physical table (`dropsTable`: a
 *   drop-and-recreate or a key rebuild) or recreates it
 *   ({@link runRecreatesTable}, a destructive option change's `'recreate'`):
 *   every view reading the table;
 * - the physical columns it retypes in place or rebuilds (derived): the
 *   views reading one of them ({@link viewColumnReads});
 * - `undefined` — nothing.
 * One rule for every adapter — the recreate is cheap where nothing refuses.
 */
export function rebuiltUnderViews(
  facts: TTableFacts,
  safe: boolean,
): "table" | ReadonlySet<string> | undefined {
  const { planEntry, diff } = facts;
  // A created table has no view over it yet; an errored one issues no DDL
  if (planEntry.status === "create" || planEntry.status === "error") {
    return undefined;
  }
  // Safe mode skips the drops, key rebuilds and option recreates
  if (
    runRecreatesTable(facts, safe) ||
    (!safe && (facts.dropsTable || !!facts.optionDiff?.changed.some((c) => c.destructive)))
  ) {
    return "table";
  }
  const columns = new Set<string>();
  if (
    diff &&
    diff.typeChanged.length > 0 &&
    typeChangeStrategy(facts.readable, diff) === "modify"
  ) {
    for (const tc of diff.typeChanged) columns.add(tc.field.physicalName);
  }
  // Safe mode skips the derived rebuilds
  if (!safe) {
    for (const dc of diff?.derivedChanged ?? []) columns.add(dc.field.physicalName);
    for (const cc of diff?.collationChanged ?? []) columns.add(cc.field.physicalName);
  }
  return columns.size > 0 ? columns : undefined;
}

/**
 * The physical columns `view` reads, by physical table: its column sources,
 * join conditions and first-row orders, filter, having and conditional
 * aggregate predicates (an aliased join's under its table). `undefined` when
 * a ref does not resolve — callers then treat the view as reading every
 * column, so a missed ref fails loudly at the engine, never silently.
 */
function viewColumnReads(view: AtscriptDbView): Map<string, Set<string>> | undefined {
  try {
    const plan = view.viewPlan;
    const tableOf = new Map<string, string>([[plan.entryTable, plan.entryTable]]);
    for (const join of plan.joins) tableOf.set(join.scope, join.targetTable);
    const mappings = view.getViewColumnMappings();
    const viewPaths = new Set(mappings.map((m) => m.viewPath));
    const reads = new Map<string, Set<string>>();
    const read = (scope: string, column: string) => {
      const table = tableOf.get(scope);
      if (table === undefined) throw new Error(`"${scope}" is not a source of the view`);
      let columns = reads.get(table);
      if (!columns) reads.set(table, (columns = new Set()));
      columns.add(column);
    };
    const readRef = (ref: AtscriptQueryFieldRef) => {
      const { table, source } = view.resolveRefSource(ref);
      read(table, source.column);
    };
    // `@db.view.having` names the view's own fields unqualified: read through their mappings
    const readNode = (node: AtscriptQueryNode, ownFields = false) =>
      walkQueryRefs(node, (ref) => {
        if (!(ownFields && !ref.type && viewPaths.has(ref.field))) readRef(ref);
      });
    for (const m of mappings) {
      // A computed column reads the view's own fields; COUNT(*) reads none
      if (m.expr === undefined && m.sourceColumn !== "*") read(m.sourceTable, m.sourceColumn);
      if (m.aggFilter) readNode(m.aggFilter);
    }
    for (const join of plan.joins) {
      readNode(join.condition);
      for (const { ref } of join.first?.order ?? []) readRef(ref);
    }
    if (plan.filter) readNode(plan.filter);
    if (plan.having) readNode(plan.having, true);
    return reads;
  } catch {
    return undefined;
  }
}

/**
 * The sources of `view` the run changes under it — the view is recreated
 * with them, its own definition unchanged: a managed view the run recreates
 * (`recreatedViews`), or a table it rebuilds ({@link rebuiltUnderViews}) as
 * a whole or in a column the view reads ({@link viewColumnReads}; unresolved
 * reads count as every column). PostgreSQL refuses each under a dependent
 * view.
 */
export function viewCascadeSources(
  view: AtscriptDbView,
  sources: readonly string[],
  recreatedViews: ReadonlySet<string>,
  rebuilt: ReadonlyMap<string, "table" | ReadonlySet<string>>,
): string[] {
  let reads: Map<string, Set<string>> | undefined | null = null; // null: not read yet
  const readsAny = (source: string, columns: ReadonlySet<string>) => {
    if (reads === null) reads = viewColumnReads(view);
    const read = reads?.get(source);
    return !reads || [...columns].some((c) => read?.has(c));
  };
  return sources.filter((source) => {
    const work = rebuilt.get(source);
    return recreatedViews.has(source) || work === "table" || (!!work && readsAny(source, work));
  });
}

/**
 * Whether nullable/default changes need DDL on this adapter: in-place modify,
 * or a recreate on a live-introspected one (SQLite). Snapshot-based adapters
 * (MongoDB) have no column constraint to change — they only update the
 * snapshot, even with a `recreateTable`.
 */
function needsDdlForNullableDefaults(adapter: BaseDbAdapter): boolean {
  return (
    (!!adapter.supportsColumnModify && !!adapter.syncColumns) ||
    (!!adapter.recreateTable && !!adapter.getExistingColumns)
  );
}

/**
 * The `syncIndexes` options the run will pass for this table — what the plan
 * passes `planIndexes`, so both report the same index work.
 */
export function plannedIndexOptions(
  facts: TTableFacts,
  safe: boolean,
): TSyncIndexesOptions | undefined {
  if (!safe) {
    return undefined;
  }
  const diff = afterJsonCopy(facts);
  return keptIndexes({
    name: facts.name,
    status: "alter",
    skipped: safeModeSkips(facts),
    typeChanges: [...(diff ? describeTypeChanges(diff) : []), ...(facts.deferredRetypes ?? [])],
  });
}

/**
 * The indexes `syncIndexes` keeps as they are because safe mode skipped
 * the change they depend on — a skipped key rebuild, the columns of a
 * skipped type-change recreate or of a type change that waits for a
 * removed table (see `TSyncIndexesOptions`).
 */
function keptIndexes(init: TSyncEntryInit): TSyncIndexesOptions | undefined {
  const skipped = init.skipped ?? [];
  const keepPrimaryKey = skipped.includes("pk-rebuild");
  const keepColumns = (init.typeChanges ?? [])
    .filter((tc) => isPendingTypeChange(tc, skipped))
    .map((tc) => tc.column);
  if (!keepPrimaryKey && keepColumns.length === 0) {
    return undefined;
  }
  return { keepPrimaryKey, keepColumns };
}

/**
 * The work `run({ safe: true })` skips on this table, in the order the
 * executor records it — the plan's safe branch reports exactly what the run
 * reports. A recreate that runs even in safe mode (an FK change on an adapter
 * without `syncForeignKeys`, a `'recreate'` type change) carries every other
 * change with it, so nothing is skipped then; an errored plan entry issues no
 * DDL either way.
 */
export function safeModeSkips(facts: TTableFacts): TSyncSkippedWork[] {
  const { readable, optionDiff } = facts;
  const diff = afterJsonCopy(facts);
  const adapter = readable.dbAdapter;
  const out: TSyncSkippedWork[] = [];
  if (facts.planEntry.status === "error") {
    return out;
  }
  const keepsColumns = leavesRebuildOut(true, diff);
  if (fkChangeRecreates(facts)) {
    if (!keepsColumns) return out;
    out.push("foreign-keys");
  }
  const strategy =
    diff && diff.typeChanged.length > 0 ? typeChangeStrategy(readable, diff) : "modify";
  if (strategy === "drop" || (strategy === "recreate" && keepsColumns)) {
    out.push("recreate");
  } else if (strategy === "recreate") {
    return out;
  }
  if (diff && hasDefinitionChanges(diff) && needsDdlForNullableDefaults(adapter)) {
    out.push("nullable-defaults");
  }
  if ((diff?.derivedChanged?.length ?? 0) > 0) {
    out.push("derived");
  }
  if (diff?.primaryKeyChanged) {
    out.push("pk-rebuild");
  }
  if ((diff?.removed.length ?? 0) > 0 && adapter.dropColumns) {
    out.push("drop-columns");
  }
  if (facts.deferredRetypes) {
    out.push("retype");
  }
  if (optionDiff?.changed.some(isSkippedBySafeMode)) {
    out.push("table-options");
  }
  return out;
}

/**
 * Safe mode keeps removed tables, so a type change over a column one of them
 * still references cannot run the way the run without `safe` runs it (that
 * run drops the removed table first — `earlyDrops`): the engine may refuse
 * the change while the constraint is in place (MySQL / PostgreSQL, unless
 * the old and new types stay compatible). The change waits for that run:
 * taken out of `facts.diff` — every type change of a table whose type
 * changes rebuild it (`'recreate'`), the referenced columns' otherwise —
 * and reported with `waitsFor` (`skipped: "retype"`, pending). A `'drop'`
 * type change is skipped by safe mode anyway, and a recreate an FK change
 * forces carries every change with it.
 */
export function deferRetainedRetypes(facts: TTableFacts, removedTables: ReadonlySet<string>): void {
  const { readable, diff } = facts;
  const blockers = facts.retypedInboundFks?.filter((fk) => removedTables.has(fk.table));
  if (!diff || !blockers?.length || facts.planEntry.status === "error") return;
  if (fkChangeRecreates(facts)) {
    return;
  }
  const strategy = typeChangeStrategy(readable, diff);
  if (strategy !== "modify" && strategy !== "recreate") return;
  const liveName = new Map(diff.renamed.map((r) => [r.field.physicalName, r.oldName]));
  const waitsFor = (tc: TColumnDiff["typeChanged"][number]) => {
    const names = new Set([tc.field.physicalName, liveName.get(tc.field.physicalName)]);
    return [
      ...new Set(
        blockers.filter((fk) => fk.targetFields.some((f) => names.has(f))).map((fk) => fk.table),
      ),
    ].toSorted();
  };
  const held = new Map(
    diff.typeChanged.map((tc) => [tc, waitsFor(tc)] as const).filter(([, w]) => w.length > 0),
  );
  if (held.size === 0) return;
  const all = [...new Set(blockers.map((fk) => fk.table))].toSorted();
  const deferred = strategy === "recreate" ? diff.typeChanged : [...held.keys()];
  facts.deferredRetypes = deferred.map((tc) => ({
    ...describeTypeChange(tc),
    waitsFor: strategy === "recreate" ? all : held.get(tc)!,
  }));
  facts.diff = { ...diff, typeChanged: diff.typeChanged.filter((tc) => !deferred.includes(tc)) };
}

/** The plan-shaped summary of a {@link TJsonColumnMigration}. */
export function describeJsonMigration(
  migration: TJsonColumnMigration,
): Pick<TSyncEntryInit, "jsonCopies" | "jsonified"> {
  return {
    jsonCopies:
      migration.copies.length > 0
        ? migration.copies.map((c) => ({ from: c.source, to: c.targets.map((t) => t.column) }))
        : undefined,
    jsonified: migration.jsonify.length > 0 ? migration.jsonify : undefined,
  };
}

/** Builds a human-readable description of what changed in an FK constraint. */
function buildFkChangeDetails(
  desired: { targetTable: string; targetFields: string[]; onDelete?: string; onUpdate?: string },
  existing: { targetTable: string; targetFields: string[]; onDelete?: string; onUpdate?: string },
): string {
  const parts: string[] = [];
  if (existing.targetTable !== desired.targetTable) {
    parts.push(`retarget ${existing.targetTable} → ${desired.targetTable}`);
  }
  if (
    [...existing.targetFields].toSorted().join(",") !==
    [...desired.targetFields].toSorted().join(",")
  ) {
    parts.push(`fields ${existing.targetFields.join(",")} → ${desired.targetFields.join(",")}`);
  }
  if ((existing.onDelete ?? undefined) !== (desired.onDelete ?? undefined)) {
    parts.push(`onDelete ${existing.onDelete ?? "noAction"} → ${desired.onDelete ?? "noAction"}`);
  }
  if ((existing.onUpdate ?? undefined) !== (desired.onUpdate ?? undefined)) {
    parts.push(`onUpdate ${existing.onUpdate ?? "noAction"} → ${desired.onUpdate ?? "noAction"}`);
  }
  return parts.join(", ");
}

/**
 * The plan-shaped summaries of a foreign-key diff (`entry.fkAdded` /
 * `fkRemoved` / `fkChanged`) — on plan entries and on the run entries that
 * applied them.
 */
export function describeForeignKeyChanges(
  fkDiff: TForeignKeyDiff,
): Pick<TSyncEntryInit, "fkAdded" | "fkRemoved" | "fkChanged"> {
  return {
    fkAdded: fkDiff.added.map((fk) => ({
      fields: fkColumns(fk).fields,
      targetTable: fk.targetTable,
    })),
    fkRemoved: fkDiff.removed.map((fk) => ({
      fields: fk.fields,
      targetTable: fk.targetTable,
    })),
    fkChanged: fkDiff.changed.map((fk) => ({
      fields: fkColumns(fk.desired).fields,
      targetTable: fk.desired.targetTable,
      details: buildFkChangeDetails(
        { ...fk.desired, targetFields: fkColumns(fk.desired).targetFields },
        fk.existing,
      ),
    })),
  };
}

/**
 * Folds the live FK changes `syncForeignKeys` / `planForeignKeys` report
 * into the entry: those the snapshot-based FK diff did not already name
 * (a constraint dropped or added by hand) join `fkAdded` / `fkRemoved`.
 * `true` when any was added.
 */
export function mergeLiveForeignKeyChanges(
  init: TSyncEntryInit,
  changes: void | readonly TForeignKeyChange[],
): boolean {
  if (!changes || changes.length === 0) {
    return false;
  }
  const known = new Set(
    [...(init.fkAdded ?? []), ...(init.fkRemoved ?? []), ...(init.fkChanged ?? [])].map((fk) =>
      fkKey(fk.fields),
    ),
  );
  let merged = false;
  for (const change of changes) {
    const key = fkKey(change.fields);
    if (known.has(key)) {
      continue;
    }
    known.add(key);
    const fk = { fields: change.fields, targetTable: change.targetTable ?? "" };
    if (change.action === "add") {
      init.fkAdded = [...(init.fkAdded ?? []), fk];
    } else {
      init.fkRemoved = [...(init.fkRemoved ?? []), fk];
    }
    merged = true;
  }
  return merged;
}

/** The plan-shaped nullable / default / collation change summaries of a diff. */
export function describeNullableDefaults(
  diff: TColumnDiff,
): Pick<TSyncEntryInit, "nullableChanges" | "defaultChanges" | "collationChanges"> {
  return {
    nullableChanges: diff.nullableChanged.map((nc) => ({
      column: nc.field.physicalName,
      toNullable: nc.field.optional,
    })),
    defaultChanges: diff.defaultChanged.map((dc) => ({
      column: dc.field.physicalName,
      oldDefault: dc.oldDefault,
      newDefault: dc.newDefault,
    })),
    collationChanges: diff.collationChanged?.map(({ field, from, to }) => ({
      column: field.physicalName,
      from,
      to,
    })),
  };
}

/**
 * `dropTable()` + `ensureTable()` for `@db.sync.method "drop"` and destructive
 * option changes. Sync-owned drops never CASCADE: the managed views reading
 * the table were dropped before the table ops ({@link rebuiltUnderViews}), so
 * only something outside the sync inventory (a user view, an unmanaged FK)
 * can still depend on it — the engine then refuses, rethrown as
 * `Drop of "<table>" failed: <cause>` for the executor's phase catch, which
 * makes it the table's error entry.
 */
async function dropAndRecreate(
  adapter: BaseDbAdapter,
  init: TSyncEntryInit,
  name: string,
  ensureOpts: TEnsureTableOptions | undefined,
): Promise<void> {
  try {
    await adapter.dropTable!();
    await adapter.ensureTable(ensureOpts);
  } catch (error) {
    throw new Error(`Drop of "${name}" failed: ${(error as Error).message}`, { cause: error });
  }
  init.recreated = true;
  init.status = "alter";
}

/**
 * `recreateTable()` before the column diff is applied: it copies the rows by
 * column name, so the columns renamed in this run are renamed first — under
 * the old name their values would not be copied — and the new ones are added,
 * which fills them in the rows that exist (a derived one computes itself).
 */
async function recreateWithColumns(
  readable: AtscriptDbReadable,
  diff: TColumnDiff,
  init: TSyncEntryInit,
): Promise<void> {
  const adapter = readable.dbAdapter;
  const added = diff.added.filter((field) => !field.derived);
  if ((diff.renamed.length > 0 || added.length > 0) && adapter.syncColumns) {
    const { renamed } = await adapter.syncColumns({
      added,
      removed: [],
      renamed: diff.renamed,
      typeChanged: [],
      nullableChanged: [],
      defaultChanged: [],
      conflicts: [],
    });
    init.columnsRenamed = ownColumns(readable, renamed);
  }
  await adapter.recreateTable!();
  init.recreated = true;
  init.status = "alter";
  reportAdded(init, diff);
}

/** The new columns of a table made again: part of it, so no `syncColumns` result names them. */
function reportAdded(init: TSyncEntryInit, diff: TColumnDiff): void {
  if (diff.added.length === 0) return;
  init.columnsAdded = [...(init.columnsAdded ?? []), ...diff.added.map((f) => f.physicalName)];
}

async function applyColumnDiff(
  adapter: BaseDbAdapter,
  readable: AtscriptDbReadable,
  diff: TColumnDiff,
  init: TSyncEntryInit,
  safe: boolean,
  logger: TGenericLogger,
  ensureOpts: TEnsureTableOptions | undefined,
): Promise<void> {
  const name = readable.tableName;

  // Handle rename conflicts
  if (diff.conflicts.length > 0) {
    const errors: string[] = diff.conflicts.map((c) => renameConflictMessage(name, c));
    for (const msg of errors) {
      logger.error?.(`[schema-sync] ${msg}`);
    }
    init.errors = [...(init.errors ?? []), ...errors];
    init.status = "error";
  }

  // Handle type changes
  // Adapters with supportsColumnModify (e.g. MySQL) can ALTER in-place;
  // others require @db.sync.method "recreate"/"drop" or error out.
  let needsSyncColumns = false;
  if (diff.typeChanged.length > 0 && init.status !== "error") {
    const strategy = typeChangeStrategy(readable, diff);
    const typeChanges = describeTypeChanges(diff);
    if (strategy !== "none") {
      init.typeChanges = typeChanges;
    }
    if (strategy === "drop" || (strategy === "recreate" && leavesRebuildOut(safe, diff))) {
      if (safe) {
        // Safe mode drops neither the table nor a removed field's column: the
        // change stays pending, reported like a skipped key rebuild, and the
        // next run without `safe` recreates.
        markSkipped(init, "recreate");
        init.status = "alter";
        const cols = typeChanges
          .map((tc) => `${tc.column}: ${tc.fromType} → ${tc.toType}`)
          .join(", ");
        logger.warn?.(
          `[schema-sync] Type change on "${name}" (${cols}) — ${strategy === "drop" ? "drop-and-recreate" : "recreate"} skipped (safe mode)`,
        );
      } else {
        await dropAndRecreate(adapter, init, name, ensureOpts);
        reportAdded(init, diff);
      }
    } else if (strategy === "recreate") {
      await recreateWithColumns(readable, diff, init);
    } else if (strategy === "modify") {
      // Adapter can handle type changes in-place (e.g. MySQL MODIFY COLUMN)
      // Defer to the single syncColumns call below
      needsSyncColumns = true;
      init.status = "alter";
    } else {
      // Defensive copy of the plan rule (`populatePlanFromDiff`): reachable
      // only when discovery had no diff — a pending rename whose old name
      // the adapter could not introspect (`facts.existing === undefined`).
      const errors = typeChangeErrors(readable, diff);
      for (const msg of errors) {
        logger.error?.(`[schema-sync] ${msg}`);
      }
      init.errors = errors;
      init.status = "error";
    }
  }

  // Handle nullable/default changes via table recreation (skip if already recreated or errored)
  // These require recreating the table for adapters that enforce constraints (e.g., SQLite)
  // For schema-less adapters (MongoDB), no DB action is needed — snapshot update handles it
  // Adapters with supportsColumnModify defer these to the single syncColumns call below
  // Skip in safe mode — recreation could drop columns that should be preserved
  if (hasDefinitionChanges(diff)) {
    if (!safe && !init.recreated && init.status !== "error") {
      if (adapter.supportsColumnModify && adapter.syncColumns) {
        needsSyncColumns = true;
        init.status = "alter";
      } else if (needsDdlForNullableDefaults(adapter)) {
        await recreateWithColumns(readable, diff, init);
      } else {
        // Schema-less adapter — just mark as alter; snapshot will be updated
        init.status = "alter";
      }
      // Applied (MODIFY / recreate / snapshot) — reported on the run entry
      Object.assign(init, describeNullableDefaults(diff));
    } else if (init.status !== "error") {
      if (!safe || !needsDdlForNullableDefaults(adapter) || init.recreated) {
        // Carried by the recreate above, or (schema-less) by the snapshot
        Object.assign(init, describeNullableDefaults(diff));
      }
      // An error entry stays an error (its DDL failed or was refused, so the
      // change is pending and the snapshot and hash are withheld); a
      // recreated table already carries the change and keeps `alter`.
      if (safe && !init.recreated && needsDdlForNullableDefaults(adapter)) {
        // Safe mode issued no DDL: the change stays pending, reported exactly
        // as `plan()` reports it. A schema-less adapter only updates the
        // snapshot — nothing is pending.
        Object.assign(init, describeNullableDefaults(diff));
        markSkipped(init, "nullable-defaults");
        logger.warn?.(
          `[schema-sync] Nullable/default/collation change on "${name}" — skipped (safe mode)`,
        );
      }
      init.status = "alter";
    }
  }

  // Handle renames, adds, type changes, and nullable changes via syncColumns
  // For supportsColumnModify adapters, this single call handles everything
  if (
    !init.recreated &&
    init.status !== "error" &&
    (diff.added.length > 0 || diff.renamed.length > 0 || needsSyncColumns) &&
    adapter.syncColumns
  ) {
    // (what safe mode skipped above is not handed over)
    const syncResult = await adapter.syncColumns(
      safe
        ? { ...diff, nullableChanged: [], defaultChanged: [], collationChanged: undefined }
        : diff,
    );
    init.columnsAdded = [...(init.columnsAdded ?? []), ...syncResult.added];
    init.columnsRenamed = ownColumns(readable, syncResult.renamed);
    if (syncResult.added.length > 0 || (syncResult.renamed?.length ?? 0) > 0 || needsSyncColumns) {
      init.status = "alter";
    }
  }

  // Derived columns whose live column no longer matches the model (kind /
  // expression / type) — a generated column's expression cannot be altered
  // in place: drop the column (its indexes first — engines refuse to drop an
  // indexed column) and add it back; `syncIndexes` recreates the indexes. A
  // recreated table already carries the new definition. Safe mode skips it
  // (the column-drop policy) and leaves it pending.
  const derivedChanged = diff.derivedChanged ?? [];
  if (derivedChanged.length > 0 && !init.recreated && init.status !== "error") {
    init.derivedChanges = describeDerivedChanges(diff);
    const columns = derivedChanged.map((dc) => dc.field.physicalName);
    if (safe) {
      markSkipped(init, "derived");
      init.status = "alter";
      logger.warn?.(
        `[schema-sync] Derived column change on "${name}" (${columns.join(", ")}) — rebuild skipped (safe mode)`,
      );
    } else if (adapter.dropColumns && adapter.syncColumns) {
      if (adapter.dropIndexesForColumns) {
        await adapter.dropIndexesForColumns(columns);
      }
      await adapter.dropColumns(columns);
      await adapter.syncColumns({
        added: derivedChanged.map((dc) => dc.field),
        removed: [],
        renamed: [],
        typeChanged: [],
        nullableChanged: [],
        defaultChanged: [],
        conflicts: [],
      });
      init.status = "alter";
    } else {
      // Defensive copy of the plan rule (`populatePlanFromDiff`)
      const msg = derivedRebuildUnsupported(name, columns);
      logger.error?.(`[schema-sync] ${msg}`);
      init.errors = [...(init.errors ?? []), msg];
      init.status = "error";
    }
  }

  // Primary-key field-set change — after renames/adds (the new key columns
  // exist), before drops (an old key column removed in the same sync is still
  // there for the swap). Pre-flight already refused populated tables whose
  // rows do not satisfy the new key, and `SchemaSync.execute()` already dropped the live
  // inbound FKs of retargeting children. A table recreated above already
  // carries the new key.
  if (diff.primaryKeyChanged && init.status !== "error") {
    const { from, to } = diff.primaryKeyChanged;
    if (init.recreated) {
      // A recreate above (type change / FK change / option change) already
      // built the table with the new key.
      init.pkChange = { from, to, rebuild: true };
    } else if (safe) {
      logger.warn?.(
        `[schema-sync] Primary key of "${name}" changed ${pkLabel(diff.primaryKeyChanged)} — rebuild skipped (safe mode)`,
      );
      init.pkChange = { from, to, rebuild: false };
      markSkipped(init, "pk-rebuild");
      init.status = "alter";
    } else if (adapter.rebuildPrimaryKey || adapter.recreateTable) {
      if (adapter.rebuildPrimaryKey) {
        await adapter.rebuildPrimaryKey({ from, to });
      } else {
        await adapter.recreateTable!();
        init.recreated = true;
      }
      init.pkChange = { from, to, rebuild: true };
      init.status = "alter";
    } else {
      // Defensive copy of the plan rule (see the type-change branch above).
      const msg = pkRebuildUnsupported(name, diff.primaryKeyChanged);
      logger.error?.(`[schema-sync] ${msg}`);
      init.errors = [...(init.errors ?? []), msg];
      init.status = "error";
    }
  }

  // Drop stale columns (unless errored). Safe mode leaves them pending: nothing
  // else remembers a column the model lost.
  if (init.status !== "error" && diff.removed.length > 0 && adapter.dropColumns) {
    const colNames = diff.removed.map((c) => c.name);
    init.status = "alter";
    if (safe) {
      init.columnsToDrop = colNames;
      markSkipped(init, "drop-columns");
      return;
    }
    init.columnsDropped = colNames;
    // A recreated table has the model's columns only — but documents were
    // copied whole.
    if (init.recreated && adapter.getExistingColumns) return;
    if (adapter.dropIndexesForColumns) {
      await adapter.dropIndexesForColumns(colNames);
    }
    await adapter.dropColumns(colNames);
  }
}
