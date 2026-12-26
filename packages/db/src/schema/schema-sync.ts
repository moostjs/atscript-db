import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import { AtscriptDbView } from "../table/db-view";
import { readsThrough, readThroughRefusal } from "../table/view-read-through";
import { isViewType } from "../rel/relation-helpers";
import { aliasTargetOf } from "../shared/alias-target";
import type { AtscriptDbReadable } from "../table/db-readable";
import type { BaseDbAdapter } from "../base-adapter";
import type { DbSpace } from "../table/db-space";
import type { TGenericLogger } from "../logger";
import { NoopLogger } from "../logger";
import type { TDbAggregateFn } from "../query/aggregate-fns";
import type {
  TColumnDiff,
  TDbFieldMeta,
  TDbObjectKind,
  TExistingColumn,
  TExistingTableOption,
  TReferencingForeignKey,
  TTableOptionDiff,
} from "../types";
import {
  computeTableSnapshot,
  computeViewSnapshot,
  computeSchemaHash,
  snapshotToExistingTableOptions,
  viewSnapshotSources,
} from "./schema-hash";
import type { TTableSnapshot, TViewSnapshot } from "./schema-hash";
import { computeColumnDiff, hasDefinitionChanges, renameConflictMessage } from "./column-diff";
import {
  encryptedWithoutValue,
  objectsLosingColumns,
  planJsonColumnMigration,
  textsReadAsJson,
} from "./json-column-copy";
import { computeForeignKeyDiff, fkColumns, hasForeignKeyChanges, fkKey } from "./fk-diff";
import { computeTableOptionDiff } from "./table-option-diff";
import { topoOrder, reachable, stableTopo, type TDependencyEdge } from "./dependency-order";
import { SyncStore, type TTrackedObject } from "./sync-store";
import { movedTo, type TUnfinishedRename } from "./unfinished";
import { quoteList, SyncEntry, type TSyncEntryInit, type TSyncSkippedWork } from "./sync-entry";
import {
  executeSyncTable,
  executeSyncView,
  executeDeferredForeignKeys,
  executeTableConstraints,
  planViewSync,
  dropOutdatedView,
  viewPlanStatus,
  viewRecreated,
  willDropRecreate,
  planTableInit,
  typeChangeStrategy,
  typeChangeErrors,
  pkLabel,
  pkRebuildUnsupported,
  definitionChangeUnsupported,
  foreignKeysUnsupported,
  derivedRebuildUnsupported,
  describeDerivedChanges,
  describeTypeChanges,
  describeJsonMigration,
  describeNullableDefaults,
  describeForeignKeyChanges,
  runRecreatesTable,
  rebuiltUnderViews,
  viewCascadeSources,
  mergeLiveForeignKeyChanges,
  plannedIndexOptions,
  columnDiffOptions,
  modelRenames,
  snapshotDiff,
  deferRetainedRetypes,
  type TDeferredConstraints,
  type TSyncExecutorDeps,
  type TTableFacts,
  type TViewSyncPlan,
} from "./sync-executor";

export {
  SyncEntry,
  type TSyncEntryInit,
  type TSyncColors,
  type TSyncEntryStatus,
  type TSyncSkippedWork,
} from "./sync-entry";
export { readStoredSnapshot } from "./sync-store";

// ── Public types ──────────────────────────────────────────────────────────

export interface TSyncPlan {
  /** `"up-to-date"` — the models have not changed since the last sync, and no entry has an error. */
  status: "up-to-date" | "changes-needed";
  schemaHash: string;
  entries: SyncEntry[];
  /**
   * Ids of the `dataSteps` passed to `planSchema` that have not run yet;
   * a pending step makes the plan `"changes-needed"`.
   * Absent when no steps were passed.
   */
  pendingDataSteps?: string[];
}

/** When a {@link TDataStep} runs relative to the schema DDL. */
export type TDataStepPhase = "after" | "beforeConstraints";

/** What a {@link TDataStep.run} may return. */
export interface TDataStepOutcome {
  /**
   * A short note stored with the step's record (for example, which rows it
   * changed) and reported in {@link TSyncResult.dataSteps}`.notes`. Notes
   * longer than 4096 characters are truncated, ending in `… [truncated]`.
   */
  note?: string;
}

/**
 * A one-time data step of {@link TSyncOptions.dataSteps} —
 * a backfill or data fix that must run exactly once per database, after the
 * schema change it needs.
 */
export interface TDataStep {
  /** Stable, unique id — the step is recorded under it (`data_step:<id>` in `__atscript_control`). */
  id: string;
  /**
   * When the step runs:
   * - `"after"` (default) — after all the schema DDL (tables, indexes,
   *   foreign keys, views);
   * - `"beforeConstraints"` — after the tables and their new columns exist,
   *   but before the indexes and foreign keys are synced, so the step can
   *   merge or fix rows a new `@db.index.unique` or `@db.rel.FK` would reject.
   *   Views are not synced yet either. Several `beforeConstraints` steps run
   *   in their order, all before the constraints.
   */
  phase?: TDataStepPhase;
  /**
   * The step's work. Runs in its own transaction (on adapters with
   * transactions), the record of the step committed in the same one: a step
   * that throws is rolled back, not recorded, and runs again on the next sync.
   * The record is insert-only and written first: a step another
   * sync recorded meanwhile — after taking over an expired lock — is not run
   * again. Without transactions the record is checked right before the step
   * and written after it.
   *
   * Return `{ note }` to store a note with the record — see
   * {@link TDataStepOutcome}.
   */
  run(space: DbSpace): Promise<TDataStepOutcome | void> | TDataStepOutcome | void;
  /**
   * What a failure of this step does:
   * - `"throw"` (default) — stops the run; the error is rethrown after the
   *   lock is released and the steps after it stay pending;
   * - `"warn"` — logs the error (via the sync's logger, falling back to
   *   `console`), adds `{ id, error }` to the result's `dataSteps.failed` and
   *   runs the next step. The failed step is not recorded — with transactions
   *   its writes are rolled back — so the next sync runs it again.
   *
   * Later steps must not depend on a step that may fail with `"warn"`: they
   * run, and are recorded, without it. Not allowed on a `"beforeConstraints"`
   * step — the constraints after it need its work.
   */
  onError?: "throw" | "warn";
}

export interface TSyncOptions {
  /** Pod/instance identifier for distributed locking. Default: random UUID. */
  podId?: string;
  /** Lock TTL in milliseconds. Default: 30000 (30s). */
  lockTtlMs?: number;
  /** How long to wait for another pod's lock before giving up. Default: 60000 (60s). */
  waitTimeoutMs?: number;
  /** Poll interval when waiting for lock. Default: 500ms. */
  pollIntervalMs?: number;
  /** Force sync even if hash matches. Default: false. */
  force?: boolean;
  /**
   * Safe mode — skip destructive operations (column/table drops, `'drop'`
   * recreates, table-option changes that recreate the table or lose rows, key rebuilds, nullable /
   * default DDL). Skipped work is pending (`entry.skipped`): a later safe
   * run is up to date, the next run without `safe` applies it. Default: false.
   */
  safe?: boolean;
  /**
   * Logger for sync progress and failures (DDL errors inside a table's step
   * are logged and recorded on its entry, not thrown). Default: NoopLogger —
   * pass `console` to surface them.
   */
  logger?: TGenericLogger;
  /**
   * What to do when the run finishes with errored entries (failed DDL inside
   * a table's step, external-view checks, pre-flight refusals, …):
   * - `"warn"` (default) — emit a one-line summary plus per-entry error lines
   *   via the configured logger, **falling back to `console` when no logger
   *   is set** (errors are never silently swallowed by the NoopLogger default);
   * - `"throw"` — same reporting, then throw after snapshots/locks are handled;
   * - `"silent"` — legacy behavior: outcome is only observable on the result.
   */
  onError?: "throw" | "warn" | "silent";
  /**
   * One-time data steps, run in order after the schema DDL,
   * under the sync lock — also when the schema itself is up to date. Each
   * step runs once per database: once it committed, its id is recorded and
   * later syncs skip it. A step that throws stops the run (the error is
   * rethrown after the lock is released); the steps after it stay pending —
   * unless the step sets `onError: "warn"` (see
   * {@link TDataStep.onError}).
   * Steps do not run when the sync is refused or an entry errored.
   * A step with `phase: "beforeConstraints"` runs before the
   * indexes and foreign keys are synced — see {@link TDataStep.phase}; when
   * it throws, the run records what it applied (tables, renames, columns),
   * errors the entries still waiting for constraints, skips views and drops,
   * withholds the hash and rethrows — the next sync runs the step again.
   */
  dataSteps?: readonly TDataStep[];
}

export interface TSyncResult {
  /**
   * - `"up-to-date"` — stored hash matches, nothing ran;
   * - `"synced"` — the run executed and every entry landed;
   * - `"failed"` — the run executed but at least one entry
   *   errored (its DDL failed, or a constraint the stored rows break was not
   *   created): the others are applied, the errored ones are `error` entries
   *   and the schema hash is not stored, so the next sync retries them;
   * - `"synced-by-peer"` — another pod synced while this one waited for the lock;
   * - `"refused"` — pre-flight found a change that cannot be
   *   applied safely: NO DDL ran, tracking/snapshots/hash are untouched, the
   *   lock is released. `entries` is the full plan with the refused entries
   *   as `error` entries (`refused: true`).
   */
  status: "up-to-date" | "synced" | "failed" | "synced-by-peer" | "refused";
  schemaHash: string;
  entries: SyncEntry[];
  /**
   * The {@link TSyncOptions.dataSteps} this call ran, and those still pending:
   * not recorded after this call, so a later sync runs them (steps an earlier
   * sync recorded are in neither list; a refused or errored run leaves every
   * unrecorded step pending). Absent when no steps were passed.
   *
   * `notes` holds the notes the steps that ran here returned
   * (by step id, see {@link TDataStepOutcome}); `failed` lists the
   * `onError: "warn"` steps that failed here — still pending. Each is present
   * only when not empty.
   */
  dataSteps?: {
    ran: string[];
    pending: string[];
    notes?: Record<string, string>;
    failed?: Array<{ id: string; error: unknown }>;
  };
}

// ── Internal discovery types ──────────────────────────────────────────────

/** The inventory after `resolveAndHash`: categorised readables + schema hash. */
interface TResolvedInventory {
  tables: AtscriptDbReadable[];
  views: AtscriptDbView[];
  externalViews: AtscriptDbView[];
  hash: string;
}

/** A tracked entry that is no longer in the inventory. */
interface TRemovedFacts extends TTrackedObject {
  /** Live inbound FKs (tables only) — probed only when ≥ 2 tables are removed. */
  inbound?: TReferencingForeignKey[];
  snapshot: TTableSnapshot | TViewSnapshot | null;
}

interface TDiscovery {
  tables: TTableFacts[];
  tableByName: ReadonlyMap<string, TTableFacts>;
  /** Keyed by the name the table has in the database right now. */
  tableByDbName: ReadonlyMap<string, TTableFacts>;
  /**
   * Managed views in execution order: a view after the managed views it
   * reads, inventory order otherwise.
   */
  views: AtscriptDbView[];
  externalViews: AtscriptDbView[];
  allReadables: AtscriptDbReadable[];
  /** Tables of a `@db.table.renamed` whose old and new name both exist. */
  renameConflicts: AtscriptDbReadable[];
  hash: string;
  trackedNames: Set<string>;
  /** The renames unfinished runs recorded. */
  renames: readonly TUnfinishedRename[];
  viewPlans: Map<string, TViewSyncPlan>;
  /** Parallel to `views`. */
  viewEntries: SyncEntry[];
  /** Direct sources of each managed view — entry + join targets, physical names. */
  viewSources: ReadonlyMap<string, string[]>;
  /** Managed views that read each other in a cycle (pre-flight refusal), if any. */
  viewCycle?: string[];
  /** Removed views in drop order — dependents first, from their stored snapshots. */
  removedViewOrder: string[];
  /** Physical object kind under each managed view's name. */
  viewObjectKinds: Map<string, TDbObjectKind | undefined>;
  externalEntries: SyncEntry[];
  removed: TRemovedFacts[];
  removedByName: ReadonlyMap<string, TRemovedFacts>;
  /** Every removed table — a live FK from inside the set never blocks a drop. */
  removedTableSet: ReadonlySet<string>;
  /**
   * Drop entries in execution order (views first, then tables children-first,
   * cycles as groups) — `plan()` reports them, `execute()` reuses them.
   */
  dropEntries: ReadonlyMap<string, SyncEntry>;
  /** Desired tables, parents first (SCC groups). */
  createOrder: string[][];
  /**
   * Removed-table groups (children first, cycles as one group) dropped right
   * before the inventory table they block — one whose execution drops its
   * physical table (`dropsTable`) while a removed table still references it —
   * keyed by that table. Each group is assigned once, to the first such table
   * in `createOrder`. Empty in safe mode (nothing is dropped).
   */
  earlyDrops: ReadonlyMap<string, string[][]>;
  /** The remaining removed-table groups, children first, dropped after the views. */
  lateDropOrder: string[][];
  /** FK parents of each table, plus the tables dropped right before it. */
  tableDependsOn: Map<string, string[]>;
  /**
   * FK targets and view sources outside the inventory, by {@link targetKey}
   * (`schema.name` in a `@db.schema`) → present in the DB? (`undefined` =
   * not checkable).
   */
  externalTargets: Map<string, boolean | undefined>;
}

/**
 * One step of the ordering walk `plan()` and `run()` share: entries are
 * reported in exactly this order, and `run()` executes in it.
 */
type TOrderedStep =
  /** A removed-table group — early (right before the table it blocks) or late. */
  | { kind: "drop"; group: string[] }
  | { kind: "table"; name: string; cycle?: Set<string> }
  /** Every table exists now — cycle members add their deferred FKs. */
  | { kind: "deferred-fks" }
  | { kind: "view"; index: number }
  | { kind: "external"; index: number }
  | { kind: "drop-view"; name: string };

/** Run state `dropRemovedGroup` shares between early and late drops. */
interface TDropGroupContext {
  d: TDiscovery;
  /** Removed entries that were NOT dropped — they stay tracked (I2). */
  retained: TTrackedObject[];
  droppedNames: Set<string>;
}

/** Keeps a removed-table group tracked (safe mode, blocked or failed drop). */
function retain(group: string[], ctx: Pick<TDropGroupContext, "d" | "retained">): void {
  ctx.retained.push(...group.map((name) => ctx.d.removedByName.get(name)!));
}

// ── Helpers ──────────────────────────────────────────────────────────────

/** A view source's or FK target's key: `schema.name` in a `@db.schema`, else `name`. */
function targetKey(name: string, schema: string | undefined): string {
  return schema ? `${schema}.${name}` : name;
}

/** A physical object by name, in its `@db.schema`. */
type TObjectRef = { name: string; schema?: string };

/** The physical sources of a managed view by {@link targetKey} — the entry, then each join target, once. */
function viewSourceRefs(view: AtscriptDbView): Map<string, TObjectRef> {
  const { entryTable, entrySchema, joins } = view.viewPlan;
  const refs: TObjectRef[] = [
    { name: entryTable, schema: entrySchema },
    ...joins.map((j) => ({ name: j.targetTable, schema: j.targetSchema })),
  ];
  return new Map(refs.map((r) => [targetKey(r.name, r.schema), r]));
}

function sortedUnique(names: Iterable<string>): string[] {
  return [...new Set(names)].toSorted();
}

/** Adds `msg` to the refusal list of `name`. */
function addRefusal(refusals: Map<string, string[]>, name: string, msg: string): void {
  const list = refusals.get(name);
  if (list) {
    list.push(msg);
  } else {
    refusals.set(name, [msg]);
  }
}

/** The entry with the refusal texts folded in as a refused `error` entry. */
function withRefusals(init: TSyncEntryInit, msgs: string[] | undefined): SyncEntry {
  if (!msgs || msgs.length === 0) {
    return new SyncEntry(init);
  }
  return new SyncEntry({
    ...init,
    status: "error",
    errors: [...(init.errors ?? []), ...msgs],
    refused: true,
  });
}

/** Human label of each kind of skipped work, for the safe-mode warning. */
const SKIPPED_LABELS: Record<TSyncSkippedWork, string> = {
  "pk-rebuild": "primary-key rebuild",
  recreate: "table recreate",
  "foreign-keys": "foreign-key change",
  "table-options": "table-option change",
  "nullable-defaults": "nullable/default/collation change",
  "drop-columns": "column drop",
  derived: "derived-column rebuild",
  retype: "type change waiting for a removed table",
};

/**
 * The removed tables whose drop must precede `t`'s own drop/rebuild: those
 * with a live FK to `t` (its probed inbound FKs; when the adapter cannot
 * probe them, the removed tables' stored snapshots — the same fallback as
 * the drop graph), closed over the removed-table graph (child → parent) so
 * a referencer's own removed children come first.
 */
function removedBlockers(
  t: TTableFacts,
  removedTables: TRemovedFacts[],
  removedTableSet: ReadonlySet<string>,
  dropEdges: TDependencyEdge[],
): Set<string> {
  const direct: string[] = [];
  if (t.inboundFks) {
    for (const fk of t.inboundFks) {
      if (removedTableSet.has(fk.table)) {
        direct.push(fk.table);
      }
    }
  } else {
    for (const r of removedTables) {
      if (
        r.snapshot &&
        "foreignKeys" in r.snapshot &&
        r.snapshot.foreignKeys.some((fk) => fk.targetTable === t.dbName)
      ) {
        direct.push(r.name);
      }
    }
  }
  return reachable(direct, dropEdges);
}

// ── SchemaSync ────────────────────────────────────────────────────────────

/** A data step's own failure (not a lock loss), carrying the step's id and its error. */
class DataStepFailure {
  constructor(
    readonly stepId: string,
    readonly error: unknown,
  ) {}
}

/**
 * A run's `dataSteps` report: `pending` starts as the steps not recorded yet;
 * a step leaves it once settled (run here, or found recorded by a peer that
 * took the lock over), joining `ran` when it ran here.
 */
type TStepsReport = NonNullable<TSyncResult["dataSteps"]>;

/** The pending `beforeConstraints` steps `execute()` runs, the run's report, and a failure. */
interface TEarlySteps {
  steps: readonly TDataStep[];
  /** The run's pod id — recorded with each step it runs. */
  podId: string;
  report: TStepsReport;
  failure?: DataStepFailure;
}

/** Rethrows a data step's own error as is (a lock loss passes through). */
function rethrowStepError(error: unknown): never {
  throw error instanceof DataStepFailure ? error.error : error;
}

/** The longest note a data step's record keeps, in characters. */
const NOTE_MAX = 4096;
const NOTE_TRUNCATED = "… [truncated]";

/** A step's note as stored: a non-empty string, capped at {@link NOTE_MAX}. */
function capNote(note: unknown): string | undefined {
  if (typeof note !== "string" || note === "") return undefined;
  if (note.length <= NOTE_MAX) return note;
  // Never end the kept part on half of a surrogate pair
  const kept = note.slice(0, NOTE_MAX - NOTE_TRUNCATED.length).replace(/[\uD800-\uDBFF]$/, "");
  return kept + NOTE_TRUNCATED;
}

/** The `__atscript_control` key a data step is recorded under. */
function dataStepKey(id: string): string {
  return `data_step:${id}`;
}

/** The steps as given, after checking their ids are non-empty and unique. */
function checkDataSteps(steps: readonly TDataStep[] | undefined): readonly TDataStep[] {
  if (!steps?.length) return [];
  const seen = new Set<string>();
  for (const step of steps) {
    if (typeof step.id !== "string" || step.id === "") {
      throw new Error("syncSchema: every data step needs a non-empty id");
    }
    if (seen.has(step.id)) throw new Error(`syncSchema: duplicate data step id "${step.id}"`);
    if (step.phase !== undefined && step.phase !== "after" && step.phase !== "beforeConstraints") {
      throw new Error(
        `syncSchema: data step "${step.id}" has an unknown phase "${String(step.phase)}" (expected "after" or "beforeConstraints")`,
      );
    }
    if (step.onError !== undefined && step.onError !== "throw" && step.onError !== "warn") {
      throw new Error(
        `syncSchema: data step "${step.id}" has an unknown onError "${String(step.onError)}" (expected "throw" or "warn")`,
      );
    }
    if (step.onError === "warn" && step.phase === "beforeConstraints") {
      throw new Error(
        `syncSchema: data step "${step.id}" cannot use onError "warn" with phase "beforeConstraints" — the constraints after it need its work`,
      );
    }
    seen.add(step.id);
  }
  // `beforeConstraints` steps first: when no DDL runs, that is their order too.
  return [
    ...steps.filter((step) => step.phase === "beforeConstraints"),
    ...steps.filter((step) => step.phase !== "beforeConstraints"),
  ];
}

/**
 * `result` with its `dataSteps` report — unchanged when no steps were passed;
 * none ran and none is pending when `report` is omitted.
 */
function withSteps(
  result: TSyncResult,
  steps: readonly TDataStep[],
  report: TStepsReport = { ran: [], pending: [] },
): TSyncResult {
  return steps.length === 0 ? result : { ...result, dataSteps: report };
}

/**
 * What a safe run stores when it left work out: the schema is synced for the
 * next safe run, but not for one without `safe`.
 */
const safeHash = (hash: string) => `${hash} safe`;

const isSynced = (stored: string | null, hash: string, safe: boolean) =>
  stored === hash || (safe && stored === safeHash(hash));

/**
 * The tables that are in the database under another name, by their name in
 * the model: `@db.table.renamed` over a tracked old name, or a rename that an
 * unfinished run did for a model this one does not follow.
 */
function pendingTableRenames(
  tables: readonly AtscriptDbReadable[],
  allReadables: readonly AtscriptDbReadable[],
  trackedNames: ReadonlySet<string>,
  renames: readonly TUnfinishedRename[],
): Map<string, string> {
  const wanted = new Set(allReadables.map((r) => r.tableName));
  const tableRenames = renames.filter((r) => r.table === undefined);
  const moved = (name?: string) =>
    movedTo(
      name,
      tableRenames,
      (n) => trackedNames.has(n),
      (n) => wanted.has(n),
    );
  const out = new Map<string, string>();
  for (const { tableName, renamedFrom } of tables) {
    // Tracked under its name: any rename ran, the old name is another table's
    if (trackedNames.has(tableName)) continue;
    const oldName =
      renamedFrom && trackedNames.has(renamedFrom)
        ? renamedFrom
        : (moved(tableName) ?? moved(renamedFrom));
    if (oldName) out.set(tableName, oldName);
  }
  return out;
}

/**
 * The renames to keep on record until a run finishes: the recorded ones, then
 * those of `d`. A repeated one moves to the end, so the order says where a
 * name is now.
 */
function unfinishedRenames(d: TDiscovery): TUnfinishedRename[] {
  let renames = [...d.renames];
  const add = ({ from, to, table }: TUnfinishedRename) => {
    renames = renames.filter((r) => r.from !== from || r.to !== to || r.table !== table);
    renames.push({ from, to, table });
  };
  for (const { name, pendingRename, diff, planEntry, readable } of d.tables) {
    // An entry the plan errored issues no DDL
    if (planEntry.status === "error") continue;
    if (pendingRename) add({ from: pendingRename, to: name });
    for (const { oldName, field } of diff?.renamed ?? []) {
      // Not renamed inside the elements of a list
      if (readable.getMetadata().insideArray(field.path)) continue;
      add({ from: oldName, to: field.physicalName, table: name });
    }
  }
  return renames;
}

export class SchemaSync {
  private readonly store: SyncStore;
  private logger: TGenericLogger;

  constructor(
    private readonly space: DbSpace,
    logger?: TGenericLogger,
  ) {
    this.logger = logger || NoopLogger;
    this.store = new SyncStore(space);
  }

  /**
   * Resolves types into categorized readables and computes the schema hash.
   * Passes each adapter's typeMapper for precise type tracking in snapshots.
   */
  private async resolveAndHash(
    types: readonly TAtscriptAnnotatedType[],
  ): Promise<TResolvedInventory> {
    const tables: AtscriptDbReadable[] = [];
    const views: AtscriptDbView[] = [];
    const externalViews: AtscriptDbView[] = [];
    // A plain `export type Admin = User` is `User` itself (@atscript/typescript
    // 0.2), so a filtered module namespace lists that type once per export
    // name — sync and hash each type once.
    for (const type of new Set(types)) {
      // A @db.alias type names a join scope inside view definitions — never
      // an object to sync (a namespace of models may list it).
      if (aliasTargetOf(type)) continue;
      // A view the space refuses to read through stays in: pre-flight reports it
      // Sync works on the table, not on somebody's rows
      const readable = (
        isViewType(type) ? this.space._getViewUnchecked(type) : this.space.getTable(type)
      )._unowned();
      if (readable.isView) {
        const view = readable as AtscriptDbView;
        if (view.isExternal) {
          externalViews.push(view);
        } else {
          views.push(view);
        }
      } else {
        tables.push(readable);
      }
    }
    const allReadables = [...tables, ...views, ...externalViews];

    const snapshots = [];
    for (const r of allReadables) {
      if (r.isView) {
        snapshots.push(computeViewSnapshot(r as AtscriptDbView));
        continue;
      }
      // Access fieldDescriptors FIRST to trigger lazy metadata build — adapter
      // hooks (onAfterFlatten) populate state that both prepareTypeMapper()
      // (e.g. which fields are vectors) and getDesiredTableOptions() depend on.
      void r.fieldDescriptors;
      // Let the adapter resolve typeMapper-affecting state (e.g. vector
      // support detection) before hashing — the hash must be deterministic
      // across runs or sync re-runs forever.
      await r.dbAdapter.prepareTypeMapper?.();
      const tm = r.dbAdapter.typeMapper?.bind(r.dbAdapter);
      const opts = r.dbAdapter.getDesiredTableOptions?.();
      snapshots.push(computeTableSnapshot(r, tm, opts));
    }
    const hash = computeSchemaHash(snapshots);

    return { tables, views, externalViews, hash };
  }

  /**
   * Checks an external view: verifies it exists in the DB and columns match.
   * Returns a SyncEntry with status 'in-sync' or 'error'.
   */
  private async checkExternalView(view: AtscriptDbView): Promise<SyncEntry> {
    const adapter = view.dbAdapter;
    const name = view.tableName;
    if (adapter.getExistingColumns) {
      // Path A: Live introspection (SQLite)
      const existing = await adapter.getExistingColumns();
      if (existing.length === 0) {
        return new SyncEntry({
          name,
          viewType: "E",
          status: "error",
          errors: [`External view "${name}" not found in the database`],
        });
      }
      // Check that declared fields exist in the view
      const existingNames = new Set(existing.map((c) => c.name));
      const missing = view.fieldDescriptors
        .filter((f) => !f.ignored && !existingNames.has(f.physicalName))
        .map((f) => f.physicalName);
      if (missing.length > 0) {
        return new SyncEntry({
          name,
          viewType: "E",
          status: "error",
          errors: [`External view "${name}" is missing columns: ${missing.join(", ")}`],
        });
      }
    } else if (adapter.tableExists) {
      // Path B: Existence check only (MongoDB — no column introspection)
      const exists = await adapter.tableExists();
      if (!exists) {
        return new SyncEntry({
          name,
          viewType: "E",
          status: "error",
          errors: [`External view "${name}" not found in the database`],
        });
      }
    }
    return new SyncEntry({ name, viewType: "E", status: "in-sync" });
  }

  /**
   * Detects tables/views present in the previous sync but absent from the
   * current schema (external views excluded — sync owns no DDL for them).
   */
  private detectRemoved(
    currentReadables: AtscriptDbReadable[],
    previous: TTrackedObject[],
    renamedTables: ReadonlyMap<string, string>,
  ): TTrackedObject[] {
    const currentSet = new Set(currentReadables.map((t) => t.tableName));
    // Build set of old names that are being renamed (not dropped)
    const renameFromSet = new Set<string | undefined>([
      ...currentReadables.map((r) => r.renamedFrom),
      ...renamedTables.values(),
    ]);
    return previous.filter(
      (entry) =>
        !currentSet.has(entry.name) && !renameFromSet.has(entry.name) && entry.viewType !== "E",
    );
  }

  /**
   * Starts a periodic heartbeat that extends the lock's TTL while sync runs.
   * Returns a handle with `stop()` to cancel and `getAbortReason()` to check
   * whether the lock was stolen or unexpectedly removed.
   *
   * At most one refresh is in flight; `stop()` resolves once it has settled,
   * so the lock is released only after the last refresh — a late refresh must
   * never race the release (or the next holder's lock).
   */
  private startHeartbeat(
    podId: string,
    ttlMs: number,
  ): {
    stop: () => Promise<void>;
    getAbortReason: () => string | undefined;
  } {
    let abortReason: string | undefined;
    let stopped = false;
    let inFlight: Promise<void> | undefined;
    const intervalMs = Math.max(Math.floor(ttlMs / 3), 1000);

    const refresh = async (): Promise<void> => {
      try {
        const status = await this.store.refreshLock(podId, ttlMs);
        if (stopped) {
          return;
        }
        if (status === "stolen") {
          abortReason = "Schema sync lock was stolen by another pod";
          this.logger.warn(
            "[schema-sync] Lock stolen by another pod — aborting after current operation",
          );
        } else if (status === "missing") {
          abortReason = "Schema sync lock was unexpectedly removed";
          this.logger.warn("[schema-sync] Lock row missing — aborting after current operation");
        }
      } catch (error) {
        if (stopped) {
          return;
        }
        this.logger.warn(
          "[schema-sync] Failed to refresh lock heartbeat (will retry):",
          error instanceof Error ? error.message : error,
        );
      }
    };

    const timer = setInterval(() => {
      if (stopped || inFlight) {
        return;
      }
      inFlight = refresh().finally(() => {
        inFlight = undefined;
      });
    }, intervalMs);

    // Don't keep the Node.js process alive just for the heartbeat
    if (typeof timer === "object" && "unref" in timer) {
      timer.unref();
    }

    return {
      async stop() {
        stopped = true;
        clearInterval(timer);
        await inFlight;
      },
      getAbortReason: () => abortReason,
    };
  }

  /**
   * Acquires the sync lock, waiting for a peer that holds it. Resolves
   * `"acquired"`, or `"synced-by-peer"` when a non-forced run finds, after a
   * wait, that the peer stored this schema's hash (and `peerDone` agrees —
   * no data step left pending). A forced run never
   * short-circuits — it waits its turn and runs. Losing the race for a freed
   * lock to another waiter just waits again, within the same `waitTimeoutMs`.
   */
  private async acquireLock(
    podId: string,
    hash: string,
    opts: {
      lockTtlMs: number;
      waitTimeoutMs: number;
      pollIntervalMs: number;
      force: boolean;
      safe: boolean;
      /** Whether the peer's run left nothing else to do (pending data steps). */
      peerDone?: () => Promise<boolean>;
    },
  ): Promise<"acquired" | "synced-by-peer"> {
    const deadline = Date.now() + opts.waitTimeoutMs;
    while (!(await this.store.tryAcquireLock(podId, opts.lockTtlMs))) {
      const free = await this.store.waitForLock(deadline - Date.now(), opts.pollIntervalMs);
      if (!free) {
        throw new Error(`Schema sync lock wait timed out after ${opts.waitTimeoutMs}ms`);
      }
      if (
        !opts.force &&
        isSynced(await this.store.readHash(), hash, opts.safe) &&
        (!opts.peerDone || (await opts.peerDone()))
      ) {
        return "synced-by-peer";
      }
    }
    return "acquired";
  }

  /** Throws if the heartbeat detected a stolen/missing lock. */
  private assertLockHeld(getAbortReason: () => string | undefined): void {
    const reason = getAbortReason();
    if (reason) {
      throw new Error(reason);
    }
  }

  /**
   * Fills in the `@db.schema` of the tracked objects whose entries predate it
   * (written before 0.1.205) from the model that still declares it, so that
   * dropping one after it leaves the model targets its schema. The tracked
   * list is otherwise written only by a run that executes — this runs on an
   * up-to-date sync too. Free for a model without `@db.schema`; otherwise one
   * read, and a write under the sync lock only when an entry lacks its schema
   * (skipped while a peer holds the lock — a later sync fills it in).
   */
  private async backfillTrackedSchemas(
    resolved: TResolvedInventory,
    podId: string,
    lockTtlMs: number,
  ): Promise<void> {
    const declared = new Map<string, string>();
    for (const r of [...resolved.tables, ...resolved.views, ...resolved.externalViews]) {
      if (r.schema) declared.set(r.tableName, r.schema);
    }
    if (declared.size === 0) return;
    const lacking = (list: TTrackedObject[]) => list.some((e) => !e.schema && declared.has(e.name));
    if (!lacking(await this.store.readTrackedList())) return;
    if (!(await this.store.tryAcquireLock(podId, lockTtlMs))) return;
    try {
      // Re-read under the lock: a run that executed meanwhile wrote its own list
      const list = await this.store.readTrackedList();
      if (!lacking(list)) return;
      await this.store.writeTrackedList(
        [],
        list.map((e) => (e.schema ? e : { ...e, schema: declared.get(e.name) })),
      );
    } finally {
      await this.releaseLock(podId);
    }
  }

  /**
   * Releases the lock without masking the run's outcome: a failed release is
   * logged (the row expires after `lockTtlMs`, blocking peers until then).
   */
  private async releaseLock(podId: string): Promise<void> {
    try {
      await this.store.releaseLock(podId);
    } catch (error) {
      this.logger.warn(
        "[schema-sync] Failed to release the sync lock — peers wait until it expires:",
        error instanceof Error ? error.message : error,
      );
    }
  }

  /** The steps not recorded yet, in order. */
  private async pendingDataSteps(steps: readonly TDataStep[]): Promise<TDataStep[]> {
    const done = await this.store.presentControlIds(steps.map((step) => dataStepKey(step.id)));
    return steps.filter((step) => !done.has(dataStepKey(step.id)));
  }

  /**
   * Runs the pending steps in order, each once with its insert-only record
   * (see {@link SyncStore.runOnce}), settling each in `report`. A step a peer
   * recorded meanwhile — it took the lock over while this run held its list —
   * is not run again. A throwing step propagates (rolled back, not recorded)
   * as a {@link DataStepFailure} — an `onError: "warn"` one is logged, listed
   * in `report.failed` and stays pending.
   */
  private async applyDataSteps(
    steps: readonly TDataStep[],
    podId: string,
    getAbortReason: () => string | undefined,
    report: TStepsReport,
  ): Promise<void> {
    for (const step of steps) {
      this.assertLockHeld(getAbortReason);
      // Unique to this run: a conflicting record that holds it is this run's own write.
      const ranAt = Date.now();
      let note: string | undefined;
      let outcome: Awaited<ReturnType<SyncStore["runOnce"]>>;
      try {
        outcome = await this.store.runOnce(
          dataStepKey(step.id),
          (withNote) => JSON.stringify({ ranAt, podId, note: withNote }),
          async () => {
            const result = (await step.run(this.space)) as TDataStepOutcome | void;
            return (note = capNote(result?.note));
          },
        );
      } catch (error) {
        if (step.onError !== "warn") throw new DataStepFailure(step.id, error);
        this.reportLogger.error(
          `[schema-sync] data step "${step.id}" failed (onError: "warn") — not recorded, the next sync runs it again:`,
          error instanceof Error ? error.message : error,
        );
        (report.failed ??= []).push({ id: step.id, error });
        continue;
      }
      report.pending = report.pending.filter((id) => id !== step.id);
      if (outcome === "ran") {
        this.logger.info?.(`[schema-sync] data step "${step.id}" applied`);
        report.ran.push(step.id);
        if (note !== undefined) (report.notes ??= {})[step.id] = note;
      } else {
        this.logger.warn(
          outcome === "recorded"
            ? `[schema-sync] data step "${step.id}" was already recorded by another sync (it took the lock over) — not run again`
            : `[schema-sync] data step "${step.id}" was recorded by another sync while this one ran it — it ran twice (the adapter has no transactions)`,
        );
      }
    }
  }

  /**
   * Runs schema synchronization with distributed locking, in three phases:
   *
   * 1. **Discover** (read-only, under the lock): introspect every table once,
   *    diff columns/FKs, read tracking, build the dependency graph.
   * 2. **Pre-flight** (pure): every change that no order of DDL can apply
   *    safely becomes a refusal. One refusal → `status: "refused"`, no DDL,
   *    nothing persisted, lock released.
   * 3. **Execute** in dependency order: removed views, then stale views
   *    (dependents first) → inbound FKs of key-changing tables → tables
   *    (parents first; a removed table that blocks a table's drop-and-recreate
   *    or key rebuild is dropped right before it) → deferred FKs of cycles →
   *    managed views (upstream views first) → external-view checks →
   *    remaining removed tables (children first) → snapshots/tracking/hash.
   */
  async run(types: readonly TAtscriptAnnotatedType[], opts?: TSyncOptions): Promise<TSyncResult> {
    this.logger = opts?.logger ?? this.logger;
    const podId = opts?.podId ?? crypto.randomUUID();
    const lockTtlMs = opts?.lockTtlMs ?? 30_000;
    const waitTimeoutMs = opts?.waitTimeoutMs ?? 60_000;
    const pollIntervalMs = opts?.pollIntervalMs ?? 500;
    const force = opts?.force ?? false;
    const safe = opts?.safe ?? false;
    const onError = opts?.onError ?? "warn";

    const steps = checkDataSteps(opts?.dataSteps);

    const resolved = await this.resolveAndHash(types);
    const { hash } = resolved;

    await this.store.ensureControlTable();

    // Quick check — skip if hash matches (and no data step is pending)
    if (!force) {
      const storedHash = await this.store.readHash();
      if (isSynced(storedHash, hash, safe) && !(await this.anyDrifted(resolved, safe))) {
        const pending = await this.pendingDataSteps(steps);
        if (pending.length === 0) {
          await this.backfillTrackedSchemas(resolved, podId, lockTtlMs);
          return withSteps({ status: "up-to-date", schemaHash: hash, entries: [] }, steps);
        }
      }
    }

    // Acquire lock (waiting for a peer that holds it). After a wait, a peer
    // that stored this hash AND ran every step means there is nothing left.
    const lock = await this.acquireLock(podId, hash, {
      lockTtlMs,
      waitTimeoutMs,
      pollIntervalMs,
      force,
      safe,
      peerDone: async () =>
        (await this.pendingDataSteps(steps)).length === 0 &&
        !(await this.anyDrifted(resolved, safe)),
    });
    if (lock === "synced-by-peer") {
      // `peerDone` confirmed the peer recorded every step
      return withSteps({ status: "synced-by-peer", schemaHash: hash, entries: [] }, steps);
    }

    // Start heartbeat — extends lock TTL every ttl/3 while sync is in progress
    const heartbeat = this.startHeartbeat(podId, lockTtlMs);

    try {
      // The steps not recorded yet — read once: only a run under the lock
      // records a step. And the double-check of the hash.
      const [todo, storedHash] = await Promise.all([
        this.pendingDataSteps(steps),
        force ? null : this.store.readHash(),
      ]);
      const report: TStepsReport = { ran: [], pending: todo.map((step) => step.id) };

      if (isSynced(storedHash, hash, safe) && !(await this.anyDrifted(resolved, safe))) {
        await this.applyDataSteps(todo, podId, heartbeat.getAbortReason, report).catch(
          rethrowStepError,
        );
        const status = report.ran.length > 0 || report.failed ? "synced" : "synced-by-peer";
        return withSteps({ status, schemaHash: hash, entries: [] }, steps, report);
      }

      // Phase 1 — discover (no DDL on managed tables/views)
      const d = await this.discover(resolved, safe);
      this.assertLockHeld(heartbeat.getAbortReason);

      // Phase 2 — pre-flight
      const refusals = this.preflight(d, safe);
      if (refusals.size > 0) {
        await this.planLiveWork(d, safe);
        const result: TSyncResult = {
          status: "refused",
          schemaHash: hash,
          entries: this.buildPlanEntries(d, safe, refusals),
        };
        this.reportOutcome(result, onError);
        return withSteps(result, steps, report);
      }

      // Phase 3 — execute. Pending `beforeConstraints` steps run inside it,
      // between the table DDL and the index / foreign-key work.
      const early: TEarlySteps = {
        steps: todo.filter((step) => step.phase === "beforeConstraints"),
        podId,
        report,
      };
      const result = await this.execute(d, safe, heartbeat.getAbortReason, early);
      // The step's own error is thrown below — the entries it errored are reported, not thrown.
      this.reportOutcome(result, early.failure && onError === "throw" ? "warn" : onError);
      // A failed `beforeConstraints` step: the run persisted what it applied
      // (the next sync resumes from there); its error is the run's error.
      if (early.failure) throw early.failure.error;
      // Data steps need the schema in place: not after an errored entry.
      if (!result.entries.some((e) => e.hasErrors)) {
        const late = todo.filter((step) => step.phase !== "beforeConstraints");
        await this.applyDataSteps(late, podId, heartbeat.getAbortReason, report).catch(
          rethrowStepError,
        );
      }
      return withSteps(result, steps, report);
    } finally {
      await heartbeat.stop();
      await this.releaseLock(podId);
    }
  }

  /** Whether a matching hash says too little about a table: see `BaseDbAdapter.isTableDrifted`. */
  private async anyDrifted({ tables }: TResolvedInventory, safe: boolean): Promise<boolean> {
    const found = await Promise.all(tables.map(async (t) => t.dbAdapter.isTableDrifted?.(safe)));
    return found.includes(true);
  }

  // ── Phase 1: discovery ─────────────────────────────────────────────────

  private async discover(resolved: TResolvedInventory, safe: boolean): Promise<TDiscovery> {
    const { tables, views: inventoryViews, externalViews, hash } = resolved;
    const allReadables = [...tables, ...inventoryViews, ...externalViews];
    const [previouslyTracked, renames] = await Promise.all([
      this.store.readTrackedList(),
      this.store.readUnfinishedRenames(),
    ]);
    const trackedNames = new Set(previouslyTracked.map((e) => e.name));
    const pendingRenames = pendingTableRenames(tables, allReadables, trackedNames, renames);
    const removedTracked = this.detectRemoved(allReadables, previouslyTracked, pendingRenames);
    const wanted = new Set(allReadables.map((r) => r.tableName));
    const renameConflicts = tables.filter(
      ({ tableName, renamedFrom }) =>
        renamedFrom &&
        trackedNames.has(tableName) &&
        trackedNames.has(renamedFrom) &&
        !wanted.has(renamedFrom),
    );
    // A drop-and-recreate's inbound FKs matter only when a removed table
    // could block it (safe mode drops nothing early); a key rebuild's are
    // always probed (pre-flight checks retargeting).
    const probeRecreateInbound = !safe && removedTracked.some((r) => !r.isView);

    // Every read below is pure introspection — each phase runs in parallel,
    // results keep inventory order.
    const tableFacts = await Promise.all(
      tables.map((r) =>
        this.discoverTable(r, pendingRenames.get(r.tableName), renames, {
          probeRecreateInbound,
          safe,
        }),
      ),
    );
    const tableNames = new Set(tableFacts.map((t) => t.name));
    const tableByName = new Map(tableFacts.map((t) => [t.name, t]));
    const tableByDbName = new Map(tableFacts.map((t) => [t.dbName, t]));

    // Safe mode keeps the removed tables: a type change over a column one of
    // them references waits for the run that drops them.
    const removedTableSet = new Set(removedTracked.filter((r) => !r.isView).map((r) => r.name));
    if (safe) {
      for (const t of tableFacts) deferRetainedRetypes(t, removedTableSet);
    }
    /** What the run rebuilds of each table — the managed views in its way are recreated. */
    const rebuilt = new Map<string, "table" | ReadonlySet<string>>();
    for (const t of tableFacts) {
      const work = rebuiltUnderViews(t, safe);
      if (work) rebuilt.set(t.name, work);
    }

    // Managed views — a view may read other managed views:
    // order them upstream-first (inventory order otherwise), so creates run
    // in that order and drops in the reverse. A cycle is refused in pre-flight.
    const inventoryNames = new Set(allReadables.map((r) => r.tableName));
    const viewSources = new Map<string, string[]>();
    for (const view of inventoryViews) {
      viewSources.set(
        view.tableName,
        sortedUnique([...viewSourceRefs(view).values()].map((s) => s.name)),
      );
    }
    const viewTopo = stableTopo(
      inventoryViews.map((v) => v.tableName),
      (name) => viewSources.get(name) ?? [],
    );
    const viewByName = new Map(inventoryViews.map((v) => [v.tableName, v]));
    const views = viewTopo.cycle
      ? inventoryViews
      : viewTopo.order.map((name) => viewByName.get(name)!);

    // Plan + object kind under the name each view will have
    const viewFacts = await Promise.all(
      views.map(async (view) => ({
        plan: await planViewSync(view, trackedNames, this.store),
        kind: await view.dbAdapter.getObjectKind?.(view.tableName),
      })),
    );
    const viewPlans = new Map<string, TViewSyncPlan>();
    const viewEntries: SyncEntry[] = [];
    const viewObjectKinds = new Map<string, TDbObjectKind | undefined>();
    /** Managed views the run drops and recreates (own change, rename, or cascade). */
    const recreatedViews = new Set<string>();
    for (const [i, view] of views.entries()) {
      const { plan, kind } = viewFacts[i];
      // A tracked view is recreated with what the run changes under it — a
      // managed view it recreates, or a table it rebuilds or
      // retypes a read column of: its snapshot embeds no upstream definition,
      // this rule does. A view read through its entry has no object to recreate.
      if (
        trackedNames.has(view.tableName) &&
        !plan.isRenamed &&
        !plan.definitionChanged &&
        !readsThrough(view)
      ) {
        const sources = viewSources.get(view.tableName)!;
        const upstream = viewCascadeSources(view, sources, recreatedViews, rebuilt);
        if (upstream.length > 0) plan.upstreamRecreated = upstream;
      }
      if (plan.isRenamed || viewRecreated(plan)) {
        recreatedViews.add(view.tableName);
      }
      viewPlans.set(view.tableName, plan);
      viewObjectKinds.set(view.tableName, kind);
      viewEntries.push(
        new SyncEntry({
          name: view.tableName,
          status: viewPlanStatus(view, plan, trackedNames),
          viewType: view.viewPlan.materialized ? "M" : "V",
          renamedFrom: plan.isRenamed ? view.renamedFrom : undefined,
          recreated: viewRecreated(plan) || undefined,
          cascadeFrom: plan.upstreamRecreated,
          definitionChanged: plan.definitionChanged || undefined,
          // Every inventory source — tables, managed views and external views
          dependsOn: viewSources.get(view.tableName)!.filter((n) => inventoryNames.has(n)),
        }),
      );
    }

    // External views — advisory check only
    const externalEntries = await Promise.all(externalViews.map((v) => this.checkExternalView(v)));

    // Removed entries — live inbound FKs only when there is an order to
    // compute (≥ 2 removed tables); the stored snapshot is the fallback.
    // (`execute()` re-probes each table right before dropping it anyway.)
    const probeInbound = !safe && removedTracked.filter((r) => !r.isView).length >= 2;
    const removed: TRemovedFacts[] = await Promise.all(
      removedTracked.map(async (entry) => ({
        ...entry,
        snapshot: await this.store.readTableSnapshot(entry.name),
        inbound:
          probeInbound && !entry.isView
            ? await this.space.getReferencingForeignKeys(entry.name, entry.schema)
            : undefined,
      })),
    );
    const removedByName = new Map(removed.map((r) => [r.name, r]));

    // FK targets and view sources outside the inventory — do they exist in
    // the database, in their `@db.schema`? A view may read an
    // external view or one synced elsewhere; an external view of the
    // inventory is checked by `checkExternalView` instead.
    const probes = new Map<string, TObjectRef>();
    for (const t of tableFacts) {
      for (const fk of t.readable.foreignKeys.values()) {
        if (fk.targetTable !== t.name && !tableNames.has(fk.targetTable)) {
          probes.set(targetKey(fk.targetTable, fk.targetSchema), {
            name: fk.targetTable,
            schema: fk.targetSchema,
          });
        }
      }
    }
    for (const view of views) {
      for (const [key, source] of viewSourceRefs(view)) {
        if (!inventoryNames.has(source.name)) probes.set(key, source);
      }
    }
    const externalTargets = new Map(
      await Promise.all(
        [...probes].map(
          async ([key, { name, schema }]) =>
            [key, await this.space.objectExists(name, schema)] as const,
        ),
      ),
    );

    // Dependency graph — desired tables (child → parent)
    const createEdges: TDependencyEdge[] = [];
    const tableDependsOn = new Map<string, string[]>();
    for (const t of tableFacts) {
      const parents = new Set<string>();
      for (const fk of t.readable.foreignKeys.values()) {
        if (fk.targetTable !== t.name && tableNames.has(fk.targetTable)) {
          createEdges.push([t.name, fk.targetTable]);
          parents.add(fk.targetTable);
        }
      }
      tableDependsOn.set(t.name, sortedUnique(parents));
    }
    const createOrder = topoOrder(tableNames, createEdges);

    // Dependency graph — removed tables (child → parent), dropped children first
    const removedTables = removed.filter((r) => !r.isView);
    const dropEdges: TDependencyEdge[] = [];
    for (const r of removedTables) {
      if (r.inbound) {
        for (const fk of r.inbound) {
          if (fk.table !== r.name && removedTableSet.has(fk.table)) {
            dropEdges.push([fk.table, r.name]);
          }
        }
      } else if (r.snapshot && "foreignKeys" in r.snapshot) {
        for (const fk of r.snapshot.foreignKeys) {
          if (fk.targetTable !== r.name && removedTableSet.has(fk.targetTable)) {
            dropEdges.push([r.name, fk.targetTable]);
          }
        }
      }
    }
    const dropOrder = topoOrder(removedTableSet, dropEdges).toReversed();

    // A table the run drops never blocks an operation it depends on: the
    // removed tables that reference a table whose execution drops its
    // physical table (`dropsTable`) — directly, or through other removed
    // tables — are dropped right before it. Safe mode drops nothing, so
    // nothing moves.
    const earlyDrops = new Map<string, string[][]>();
    const earlyGroups = new Set<string[]>();
    if (!safe) {
      for (const name of createOrder.flat()) {
        const t = tableByName.get(name)!;
        if (!t.dropsTable && !t.retypedInboundFks?.some((fk) => removedTableSet.has(fk.table))) {
          continue;
        }
        const blockers = removedBlockers(t, removedTables, removedTableSet, dropEdges);
        const groups = dropOrder.filter(
          (group) => !earlyGroups.has(group) && group.some((n) => blockers.has(n)),
        );
        if (groups.length === 0) {
          continue;
        }
        for (const group of groups) {
          earlyGroups.add(group);
        }
        earlyDrops.set(name, groups);
        tableDependsOn.set(name, sortedUnique([...tableDependsOn.get(name)!, ...groups.flat()]));
      }
    }
    const lateDropOrder = dropOrder.filter((group) => !earlyGroups.has(group));

    // Removed views: a view that reads another removed view is dropped first
    // (PostgreSQL refuses to drop a view another view depends on; no CASCADE).
    // The stored snapshots know the sources — the physical names of aliased joins.
    const removedViewNames = removed.filter((r) => r.isView).map((r) => r.name);
    const removedViewTopo = stableTopo(removedViewNames, (name) => {
      const snapshot = removedByName.get(name)?.snapshot;
      return snapshot && "viewType" in snapshot ? viewSnapshotSources(snapshot) : [];
    });
    const removedViewOrder = removedViewTopo.cycle
      ? removedViewNames
      : removedViewTopo.order.toReversed();

    // Drop entries: views first, then tables children-first (cycles as groups)
    const dropEntries = new Map<string, SyncEntry>();
    for (const r of removed) {
      if (r.isView) {
        dropEntries.set(
          r.name,
          new SyncEntry({ name: r.name, viewType: r.viewType, status: "drop" }),
        );
      }
    }
    for (const group of dropOrder) {
      for (const name of group) {
        dropEntries.set(
          name,
          new SyncEntry({
            name,
            status: "drop",
            dependsOn: sortedUnique(
              dropEdges.filter(([, to]) => to === name).map(([from]) => from),
            ),
            dropGroup: group.length > 1 ? group : undefined,
          }),
        );
      }
    }

    return {
      tables: tableFacts,
      tableByName,
      tableByDbName,
      views,
      externalViews,
      allReadables,
      hash,
      trackedNames,
      renames,
      viewPlans,
      viewEntries,
      viewSources,
      viewCycle: viewTopo.cycle,
      removedViewOrder,
      viewObjectKinds,
      externalEntries,
      renameConflicts,
      removed,
      removedByName,
      removedTableSet,
      dropEntries,
      createOrder,
      earlyDrops,
      lateDropOrder,
      tableDependsOn,
      externalTargets,
    };
  }

  /**
   * Introspects one desired table and computes its plan entry.
   * `probeRecreateInbound` — whether a drop-and-recreate's live inbound FKs
   * are worth probing (a removed table exists that could block it).
   * `safe` — safe mode skips the key rebuild, so its plan rule does not apply.
   */
  private async discoverTable(
    readable: AtscriptDbReadable,
    pendingRename: string | undefined,
    unfinished: readonly TUnfinishedRename[],
    { probeRecreateInbound, safe }: { probeRecreateInbound: boolean; safe: boolean },
  ): Promise<TTableFacts> {
    const adapter = readable.dbAdapter;
    const name = readable.tableName;
    const init: TSyncEntryInit = {
      name,
      status: "in-sync",
      syncMethod: readable.syncMethod,
    };

    if (pendingRename) {
      init.renamedFrom = pendingRename;
      init.status = "alter";
    }
    const dbName = pendingRename ?? name;
    const renames = unfinished.filter((r) => r.table === name || r.table === dbName);

    // Read stored snapshot once — used by Path B column diff and FK diff
    const storedSnapshot = await this.store.readTableSnapshot(dbName);
    const facts: TTableFacts = {
      readable,
      name,
      pendingRename,
      dbName,
      storedSnapshot,
      renames,
      fkDiff: storedSnapshot
        ? computeForeignKeyDiff(readable.foreignKeys, storedSnapshot.foreignKeys)
        : undefined,
      dropsTable: false,
      planEntry: init,
    };

    if (adapter.getExistingColumns) {
      // Path A: Live introspection (SQLite, MySQL, PostgreSQL)
      const liveColumns: TExistingColumn[] | undefined = pendingRename
        ? adapter.getExistingColumnsForTable
          ? await adapter.getExistingColumnsForTable(pendingRename)
          : undefined
        : await adapter.getExistingColumns();
      // Tracked under the old name but not visible there — leave it to the
      // executor to introspect after the rename rather than cache "empty".
      facts.existing = pendingRename && liveColumns?.length === 0 ? undefined : liveColumns;
      if (facts.existing && facts.existing.length === 0) {
        init.status = "create";
        init.columnsToAdd = [...readable.columnDescriptors];
      } else if (facts.existing && facts.existing.length > 0) {
        const typeMapper = adapter.typeMapper?.bind(adapter);
        facts.diff = computeColumnDiff(
          readable.columnDescriptors,
          facts.existing,
          typeMapper,
          columnDiffOptions(adapter, storedSnapshot, renames),
        );
        this.populatePlanFromDiff(facts.diff, init, readable, safe);
        // Values of the ≤ 0.1.154 union layout
        const migration = planJsonColumnMigration(readable, facts.diff, storedSnapshot);
        facts.jsonMigration = migration;
        Object.assign(init, describeJsonMigration(migration));
        const refused = [...migration.errors];
        // (`--safe` drops nothing: the way to move the values by hand; the method `drop` gives
        // the table's data up)
        const losing =
          safe || readable.syncMethod === "drop" ? [] : objectsLosingColumns(facts.diff);
        const unfilled =
          readable.syncMethod === "drop"
            ? []
            : await encryptedWithoutValue(
                facts.diff,
                readable.getMetadata().encryptedFields,
                // (a renamed table is not there yet under the name that `count` reads)
                async (column) =>
                  !!pendingRename ||
                  (await adapter.count({ filter: { [column]: null }, controls: {} })) > 0,
              );
        const texts = await textsReadAsJson(readable, facts.diff, storedSnapshot, dbName);
        if (
          losing.length + unfilled.length + texts.length > 0 &&
          (await adapter.hasRows(dbName)) !== false
        ) {
          for (const field of texts) {
            refused.push(
              `"${field}" of ${name} becomes a list or an object, and its column holds plain text, which is no JSON. Add the new field under another name, move the values, then remove the old one.`,
            );
          }
          for (const field of unfilled) {
            refused.push(
              `"${field}" of ${name} is a required @db.encrypted field, and the rows of the table have no value for it. Make it optional, sync, fill it, then make it required.`,
            );
          }
          for (const field of losing) {
            refused.push(
              `"${field}" of ${name} moves from one column per nested field to a single column. Sync does not copy the values, and dropping the old columns would lose them. ` +
                `Sync with --safe (it adds the new column and keeps the old ones), move the values, then sync again.`,
            );
          }
        }
        if (refused.length > 0) {
          init.status = "error";
          init.errors = [...(init.errors ?? []), ...refused];
        } else if (
          init.status === "in-sync" &&
          (migration.copies.length > 0 || migration.jsonify.length > 0)
        ) {
          init.status = "alter";
        }
      }
    } else if (adapter.syncColumns) {
      // Path B: Snapshot-based diffing (MongoDB) — reuses storedSnapshot from above
      // (a table with a snapshot may have been dropped since)
      const exists =
        pendingRename !== undefined ||
        (adapter.tableExists ? await adapter.tableExists() : !!storedSnapshot);
      if (!exists) {
        init.status = "create";
        init.columnsToAdd = [...readable.columnDescriptors];
      } else if (storedSnapshot) {
        facts.diff = snapshotDiff(facts, storedSnapshot, this.resolveTypeMapper(adapter));
        this.populatePlanFromDiff(facts.diff, init, readable, safe);
      }
    } else if (adapter.tableExists) {
      // Path C: Schema-less, no syncColumns
      const exists = await adapter.tableExists();
      if (!exists) {
        init.status = "create";
      }
    } else {
      init.status = "create";
    }

    // Detect table option drift (e.g. MySQL engine/charset, MongoDB capped) —
    // diffed once, under the table's current name (the old name of a pending
    // rename, as the columns above); the executor applies this diff.
    const exists = init.status !== "create";
    if (exists) facts.optionDiff = await this.diffTableOptions(readable, pendingRename);
    const refusals = await adapter.syncRefusals?.({
      diff: facts.diff,
      options: facts.optionDiff,
      renamedFrom: pendingRename,
      syncMethod: readable.syncMethod,
      safe,
    });
    if (refusals && refusals.length > 0) {
      init.status = "error";
      init.errors = [...(init.errors ?? []), ...refusals];
    }
    if (exists) {
      const { optionDiff } = facts;
      const rebuild =
        safe || refusals?.length ? undefined : optionDiff?.changed.find((c) => c.destructive);
      if (rebuild && !readable.syncMethod && (await adapter.hasRows(dbName)) !== false) {
        init.status = "error";
        init.errors = [
          ...(init.errors ?? []),
          `Table option "${rebuild.key}" of ${name} changes (${rebuild.oldValue} → ${rebuild.newValue}), which needs a new table. Add @db.sync.method "recreate" (keeps the rows) or "drop" (loses them), or migrate manually.`,
        ];
      }
      // An error entry issues no DDL (the executor skips its option block and
      // returns before FK sync), so the plan reports no option or FK work on
      // it either — the facts stay for pre-flight.
      if (init.status !== "error" && optionDiff && optionDiff.changed.length > 0) {
        init.status = "alter";
        init.optionChanges = optionDiff.changed;
        if (optionDiff.changed.some((c) => c.destructive)) {
          init.recreated = true;
        }
        for (const { key, oldValue, newValue, losesRows } of optionDiff.changed) {
          if (losesRows === undefined) continue;
          this.logger.warn?.(
            `[schema-sync] Table option "${key}" of "${name}" (${oldValue} → ${newValue}): ${losesRows}${safe ? " — skipped (safe mode)" : ""}`,
          );
        }
      }
    }

    // Detect FK changes
    if (
      init.status !== "create" &&
      init.status !== "error" &&
      facts.fkDiff &&
      hasForeignKeyChanges(facts.fkDiff)
    ) {
      const fkDiff = facts.fkDiff;
      const unsupported = foreignKeysUnsupported(facts);
      init.status = unsupported ? "error" : "alter";
      if (unsupported) init.errors = [...(init.errors ?? []), unsupported];
      Object.assign(init, describeForeignKeyChanges(fkDiff));
    }

    // Primary-key change — the facts pre-flight needs (probed only when it
    // matters). `hasRows` answers for the OLD name of a pending rename; the
    // base default cannot, and says so with `undefined`.
    if (facts.diff?.primaryKeyChanged) {
      const tableName = pendingRename ? dbName : undefined;
      facts.populated = (await adapter.hasRows(tableName)) ?? "unknown";
      // A populated table keeps its rows through the rebuild when they already
      // satisfy the new key (a column added in this run holds no values yet).
      // The rows are checked before the run: a key column renamed in it is
      // counted under its live name.
      const { added, renamed } = facts.diff;
      const { to } = facts.diff.primaryKeyChanged;
      if (
        facts.populated === true &&
        adapter.countKeyViolations &&
        !added.some((f) => to.includes(f.physicalName))
      ) {
        const liveName = new Map(renamed.map((r) => [r.field.physicalName, r.oldName]));
        facts.keyViolations = await adapter.countKeyViolations(
          to.map((c) => liveName.get(c) ?? c),
          tableName,
        );
      }
    }
    // Live inbound FKs — whenever the run drops the physical table (key
    // rebuild or drop-and-recreate): pre-flight checks retargeting, and the
    // removed tables among the referencers are dropped first.
    facts.dropsTable =
      !!facts.diff?.primaryKeyChanged || willDropRecreate(readable, facts.diff, facts.optionDiff);
    if (facts.diff?.primaryKeyChanged || (probeRecreateInbound && facts.dropsTable)) {
      facts.inboundFks = await adapter.getReferencingForeignKeys?.(dbName);
    }
    // Live inbound FKs over a column whose type changes (under its live name)
    const retyped = new Set(facts.diff?.typeChanged.map((tc) => tc.field.physicalName));
    if (retyped.size > 0 && adapter.getReferencingForeignKeys) {
      for (const { field, oldName } of facts.diff!.renamed) {
        if (retyped.has(field.physicalName)) retyped.add(oldName);
      }
      facts.inboundFks ??= await adapter.getReferencingForeignKeys(dbName);
      const blocking = facts.inboundFks.filter((fk) => fk.targetFields.some((f) => retyped.has(f)));
      if (blocking.length > 0) facts.retypedInboundFks = blocking;
    }

    // Object kind under the table's current name (view where a table is
    // declared?). Probed even when no columns came back: PostgreSQL's
    // information_schema.columns omits materialized views, so an empty
    // column list does not prove that nothing sits under the name.
    if (adapter.getObjectKind) {
      facts.objectKind = await adapter.getObjectKind(dbName);
    }

    return facts;
  }

  /**
   * Folds the index / foreign-key work on each live table as it is now
   * (`planIndexes` / `planForeignKeys`) into its plan entry. Read only when
   * plan entries are reported (`plan()`, a refused run) — a run reports what
   * `syncIndexes` / `syncForeignKeys` did.
   */
  private async planLiveWork(d: TDiscovery, safe: boolean): Promise<void> {
    await Promise.all(d.tables.map((t) => this.planTableLiveWork(t, safe)));
  }

  private async planTableLiveWork(facts: TTableFacts, safe: boolean): Promise<void> {
    const adapter = facts.readable.dbAdapter;
    const init = facts.planEntry;
    // Not for a table the run creates, recreates (it rebuilds every index) or
    // still has to rename (its indexes are introspected under the new name).
    const plannable =
      init.status !== "create" &&
      init.status !== "error" &&
      // safe mode skips a destructive option change's recreate
      (safe || !init.recreated) &&
      !facts.pendingRename &&
      !runRecreatesTable(facts, safe);
    if (!plannable) {
      return;
    }
    // With the options the run passes (safe mode keeps some indexes)
    const indexChanges = await adapter.planIndexes(plannedIndexOptions(facts, safe));
    if (indexChanges.length > 0) {
      init.indexChanges = indexChanges;
      init.status = "alter";
    }
    // Foreign keys missing from (or extra on) the live table that the
    // snapshot-based FK diff cannot see — e.g. a constraint dropped by hand.
    if (
      adapter.planForeignKeys &&
      mergeLiveForeignKeyChanges(init, await adapter.planForeignKeys())
    ) {
      init.status = "alter";
    }
  }

  // ── Phase 2: pre-flight ────────────────────────────────────────────────

  /**
   * Pure validation over the discovery facts. Every refusal is a change that
   * no order of DDL can apply safely; the messages are user-facing.
   */
  private preflight(d: TDiscovery, safe: boolean): Map<string, string[]> {
    const refusals = new Map<string, string[]>();

    // Sync tracks objects by their bare name: of two it would create one
    const known = new Map<string, { schema: string; owned: boolean }>();
    for (const { tableName, schema = "", ownership } of d.allReadables) {
      const owned = ownership !== undefined;
      const same = known.get(tableName);
      const other = same?.schema;
      if (same && same.owned !== owned) {
        addRefusal(
          refusals,
          tableName,
          `Two models of "${tableName}" differ in @db.table.ownedBy: the one without it gives everybody the rows of all owners. Repeat the annotation there`,
        );
      }
      if (other === undefined) known.set(tableName, { schema, owned });
      else if (other !== schema) {
        addRefusal(
          refusals,
          tableName,
          `Two models are named "${tableName}", in ${[other, schema].map((n) => (n ? `the schema "${n}"` : "the default schema")).join(" and ")} — sync knows an object by its name alone and cannot keep them apart. Give one of them another name`,
        );
      }
    }

    // An empty list is a mistake in the start code, not a model without tables
    const [firstTable] = d.removedTableSet;
    if (!safe && d.allReadables.length === 0 && firstTable !== undefined) {
      addRefusal(
        refusals,
        firstTable,
        `No models given: this would delete every table that sync made (${[...d.removedTableSet].join(", ")}). Pass the models, or drop the tables yourself.`,
      );
    }

    // Neither renamed nor dropped, the old table would be forgotten with its rows
    for (const { tableName, renamedFrom } of d.renameConflicts) {
      addRefusal(
        refusals,
        tableName,
        `Table "${tableName}" is renamed from "${renamedFrom}", and both exist. If the rename is done, remove the leftover @db.table.renamed from the model ("${renamedFrom}" is then dropped as a removed table); otherwise move the rows by hand.`,
      );
    }

    for (const t of d.tables) {
      // The old name of a table to rename is declared again: that table would
      // be read as the one renamed away, and never created
      const holder = t.pendingRename ? d.tableByName.get(t.pendingRename) : undefined;
      if (holder && !holder.pendingRename) {
        addRefusal(
          refusals,
          t.name,
          `Table "${t.name}" is renamed from "${t.pendingRename}", and a table "${t.pendingRename}" is declared too — sync the rename first, then add the new "${t.pendingRename}" in a second sync`,
        );
      }

      // A view sits where a table is declared
      if (t.objectKind === "view" || t.objectKind === "materialized") {
        addRefusal(
          refusals,
          t.name,
          `A view "${t.dbName}" exists where table "${t.name}" is declared — drop or rename it`,
        );
      }

      const pk = t.diff?.primaryKeyChanged;
      if (pk) {
        const label = pkLabel(pk);
        // Populated table — rebuilt when its rows satisfy the new key,
        // refused in both modes otherwise
        if (t.populated === true && t.keyViolations !== 0) {
          addRefusal(
            refusals,
            t.name,
            t.keyViolations === undefined
              ? `Primary key of "${t.name}" changed ${label} but the table has rows; schema sync cannot rebuild a populated primary key. Migrate manually (or empty the table) and re-run.`
              : `Primary key of "${t.name}" changed ${label} but ${t.keyViolations} row${t.keyViolations === 1 ? " has" : "s have"} a NULL or duplicate (${pk.to.join(", ")}) — fix or remove ${t.keyViolations === 1 ? "it" : "them"} (or migrate manually) and re-run.`,
          );
        } else if (t.populated === "unknown") {
          addRefusal(
            refusals,
            t.name,
            `Primary key of "${t.name}" changed ${label} but the adapter cannot tell whether the table has rows under its old name "${t.dbName}" — implement hasRows(tableName) on the adapter, or rename the table in a separate run first.`,
          );
        }
        // Safe mode skips the rebuild itself, so the rebuild-time rules do not apply
        if (!safe) {
          // Every live inbound FK must be retargeted to the new key in this
          // run — except one from a removed table, dropped right before the
          // rebuild (`earlyDrops`). Step 2 of execute() drops the live FKs
          // before the walk; a step that then issues no DDL (an errored plan
          // entry — the parent's own or the child's) would leave the key
          // unconstrained, so it is refused instead.
          const liveInbound = (t.inboundFks ?? []).filter((fk) => {
            const removed = d.removedByName.get(fk.table);
            return !(removed && !removed.isView);
          });
          if (t.planEntry.status === "error" && liveInbound.length > 0) {
            addRefusal(
              refusals,
              t.name,
              `Primary key of "${t.name}" changed ${label} but the table's own entry has errors — fix them and re-run: ${t.planEntry.errors?.[0] ?? "see its entry"}`,
            );
          }
          for (const fk of liveInbound) {
            const child = d.tableByDbName.get(fk.table);
            if (child?.planEntry.status === "error") {
              addRefusal(
                refusals,
                t.name,
                `Primary key of "${t.name}" changed ${label} but the referencing table "${child.name}" has errors — fix them and re-run: ${child.planEntry.errors?.[0] ?? "see its entry"}`,
              );
              continue;
            }
            if (child?.pendingRename) {
              // The child's adapter resolves its NEW name, so its old
              // constraint could not be dropped before the swap.
              addRefusal(
                refusals,
                t.name,
                `Primary key of "${t.name}" changed ${label} but the referencing table "${child.name}" is renamed in the same run (from "${child.pendingRename}") — rename it in a separate run first, then retarget the foreign key and re-run.`,
              );
              continue;
            }
            const retargeted =
              child !== undefined &&
              [...child.readable.foreignKeys.values()].some(
                (desired) =>
                  desired.targetTable === t.name &&
                  fkKey(fkColumns(desired).fields) === fkKey(fk.fields) &&
                  fkKey(fkColumns(desired).targetFields) === fkKey(pk.to),
              );
            if (!retargeted) {
              addRefusal(
                refusals,
                t.name,
                `Primary key of "${t.name}" changed ${label} but "${fk.table}.${fk.fields.join(",")}" still references the old key — retarget the foreign key (or migrate manually) and re-run.`,
              );
            }
          }
          // An auto-increment column must stay in the key
          for (const f of t.readable.fieldDescriptors) {
            if (
              !f.ignored &&
              !f.isPrimaryKey &&
              f.defaultValue?.kind === "fn" &&
              f.defaultValue.fn === "increment"
            ) {
              addRefusal(
                refusals,
                t.name,
                `"${t.name}.${f.physicalName}" is auto-increment but no longer part of the primary key; auto-increment columns must be primary-key columns.`,
              );
            }
          }
        }
      }

      // FK to a target that is neither in the inventory nor in the database
      for (const fk of t.readable.foreignKeys.values()) {
        if (fk.targetTable === t.name || d.tableByName.has(fk.targetTable)) {
          continue;
        }
        const target = targetKey(fk.targetTable, fk.targetSchema);
        if (d.externalTargets.get(target) === false) {
          addRefusal(
            refusals,
            t.name,
            `FK ${t.name}.${fk.fields.join(",")} references "${target}" which is neither in the sync inventory nor present in the database`,
          );
        }
      }
    }

    // Managed views reading each other in a cycle — no order can create them
    if (d.viewCycle) {
      for (const name of new Set(d.viewCycle)) {
        addRefusal(
          refusals,
          name,
          `Managed views form a dependency cycle: ${d.viewCycle.join(" → ")}`,
        );
      }
    }

    for (const view of d.views) {
      // A physical table sits where a managed view is declared
      if (d.viewObjectKinds.get(view.tableName) === "table") {
        addRefusal(
          refusals,
          view.tableName,
          `A physical table "${view.tableName}" exists where managed view "${view.tableName}" is declared — drop or rename it`,
        );
      }
      // A `@db.view.writable` view whose rows are not 1:1 with its table's
      const writable = view.writableRefusal();
      if (writable !== undefined) addRefusal(refusals, view.tableName, writable);
      if (readsThrough(view)) {
        // No native views: read through the entry table — projection views only
        const refusal = readThroughRefusal(view);
        if (refusal !== undefined) addRefusal(refusals, view.tableName, refusal);
      } else {
        // An aggregate the adapter does not render (`aggregateFns()`)
        const fns = view.dbAdapter.aggregateFns();
        for (const col of view.getViewColumnMappings()) {
          if (col.aggFn && !fns.has(col.aggFn as TDbAggregateFn)) {
            addRefusal(
              refusals,
              view.tableName,
              `View "${view.tableName}" field "${col.viewPath}": aggregate "${col.aggFn}" is not supported by this adapter (aggregateFns())`,
            );
          }
        }
        // A computed column / first-row join the adapter does not render (`viewCapabilities()`)
        for (const problem of view.viewCapabilityProblems()) {
          addRefusal(refusals, view.tableName, problem);
        }
      }
      // A source that is neither in the inventory nor in the database
      for (const source of viewSourceRefs(view).keys()) {
        if (d.externalTargets.get(source) === false) {
          addRefusal(
            refusals,
            view.tableName,
            `View "${view.tableName}" reads "${source}" which is neither in the sync inventory nor present in the database`,
          );
        }
      }
    }

    // A removed table or view still referenced by the inventory (no drops in safe mode)
    if (!safe) {
      for (const r of d.removed) {
        const referencers: string[] = [];
        if (!r.isView) {
          for (const t of d.tables) {
            for (const fk of t.readable.foreignKeys.values()) {
              if (fk.targetTable === r.name) {
                referencers.push(`${t.name}.${fk.fields.join(",")} (@db.rel.FK)`);
              }
            }
          }
        }
        for (const view of d.views) {
          if (d.viewSources.get(view.tableName)!.includes(r.name)) {
            referencers.push(`view "${view.tableName}"`);
          }
        }
        if (referencers.length > 0) {
          addRefusal(
            refusals,
            r.name,
            `Cannot drop ${r.isView ? "view " : ""}"${r.name}": it is still referenced by ${referencers.join(", ")}. Add "${r.name}" to the sync inventory or remove the reference.`,
          );
        }
      }
    }

    return refusals;
  }

  // ── Ordering walk (shared by plan and execute) ─────────────────────────

  /**
   * The one ordering walk `plan()` and `run()` share: tables parents-first,
   * each preceded by the removed tables that block its drop/rebuild; the
   * deferred FK pass; managed views; external-view checks; removed views;
   * the remaining removed tables children-first.
   */
  private *orderedSteps(d: TDiscovery): Generator<TOrderedStep> {
    for (const group of d.createOrder) {
      const cycle = group.length > 1 ? new Set(group) : undefined;
      for (const name of group) {
        for (const early of d.earlyDrops.get(name) ?? []) {
          yield { kind: "drop", group: early };
        }
        yield { kind: "table", name, cycle };
      }
    }
    yield { kind: "deferred-fks" };
    for (const [index] of d.views.entries()) {
      yield { kind: "view", index };
    }
    for (const [index] of d.externalEntries.entries()) {
      yield { kind: "external", index };
    }
    for (const name of d.removedViewOrder) {
      yield { kind: "drop-view", name };
    }
    for (const group of d.lateDropOrder) {
      yield { kind: "drop", group };
    }
  }

  /** The plan entries in execution order, refusals folded in as `error` entries. */
  private buildPlanEntries(
    d: TDiscovery,
    safe: boolean,
    refusals: Map<string, string[]>,
  ): SyncEntry[] {
    const refused = (e: SyncEntry): SyncEntry =>
      refusals.has(e.name) ? withRefusals(e.toInit(), refusals.get(e.name)) : e;
    const entries: SyncEntry[] = [];

    for (const step of this.orderedSteps(d)) {
      switch (step.kind) {
        case "drop": {
          if (!safe) {
            entries.push(...step.group.map((name) => refused(d.dropEntries.get(name)!)));
          }
          break;
        }
        case "table": {
          const t = d.tableByName.get(step.name)!;
          entries.push(
            withRefusals(
              planTableInit(t, safe, d.tableDependsOn.get(step.name)),
              refusals.get(step.name),
            ),
          );
          break;
        }
        case "deferred-fks": {
          break;
        }
        case "view": {
          entries.push(refused(d.viewEntries[step.index]));
          break;
        }
        case "external": {
          entries.push(d.externalEntries[step.index]);
          break;
        }
        case "drop-view": {
          if (!safe) {
            entries.push(refused(d.dropEntries.get(step.name)!));
          }
          break;
        }
      }
    }
    return entries;
  }

  // ── Phase 3: execute ───────────────────────────────────────────────────

  private async execute(
    d: TDiscovery,
    safe: boolean,
    getAbortReason: () => string | undefined,
    early: TEarlySteps,
  ): Promise<TSyncResult> {
    const { hash, allReadables } = d;
    await this.store.markUnfinished(hash, unfinishedRenames(d));
    this.assertLockHeld(getAbortReason);
    const deps = this.buildExecutorDeps();
    const entries: SyncEntry[] = [];
    /** Removed entries that were NOT dropped — they stay tracked (I2). */
    const retained: TTrackedObject[] = [];
    const droppedNames = new Set<string>();

    // 1. Drop removed views, then tracked views whose definition changed (or
    //    that are being renamed, or that read a recreated view or a table the
    //    run rebuilds or retypes) BEFORE table ops — their old definitions may
    //    reference columns the table sync is about to drop or retype, or the
    //    table it is about to drop (SQLite and Postgres refuse DROP COLUMN
    //    while a view depends on the column, Postgres a DROP TABLE or ALTER
    //    COLUMN TYPE too). Dependents go first (removed views may read
    //    stale managed views; managed views drop in reverse creation order):
    //    PostgreSQL refuses to drop a view another view depends on, and sync
    //    never drops with CASCADE. Removed-view outcomes are reported at their
    //    place in the walk.
    /**
     * Managed views whose step failed, with the message: a stale definition
     * that could not be dropped (→ error entry, not recreated), or a create
     * that errored — their dependents are not created over a missing source.
     */
    const failedViews = new Map<string, string>();
    /**
     * Pending renames that did NOT run (the rename failed, or the entry
     * issued no DDL): the object still exists under its old name, so it stays
     * tracked there and keeps its old-name snapshot — the next run sees the
     * rename as pending again. Keyed by the readable's (new) name.
     */
    const stillUnderOldName = new Map<string, TTrackedObject>();
    const droppedViewEntries = new Map<string, SyncEntry>();
    for (const name of d.removedViewOrder) {
      const r = d.removedByName.get(name)!;
      if (safe) {
        retained.push(r);
        continue;
      }
      try {
        await this.space.dropViewByName(r.name, r.schema);
        droppedViewEntries.set(r.name, d.dropEntries.get(r.name)!);
        droppedNames.add(r.name);
      } catch (error) {
        const msg = `Drop of view "${r.name}" failed: ${(error as Error).message}`;
        this.logger.error?.(`[schema-sync] ${msg}`);
        droppedViewEntries.set(
          r.name,
          new SyncEntry({ name: r.name, viewType: r.viewType, status: "error", errors: [msg] }),
        );
        retained.push(r);
      }
    }
    for (const view of d.views.toReversed()) {
      const plan = d.viewPlans.get(view.tableName)!;
      try {
        await dropOutdatedView(view, plan, this.space);
      } catch (error) {
        failedViews.set(view.tableName, this.stepFailed(error, "View sync", view.tableName));
        if (plan.isRenamed) {
          stillUnderOldName.set(view.tableName, {
            name: view.renamedFrom!,
            isView: true,
            viewType: view.viewPlan.materialized ? "M" : "V",
            schema: view.schema,
          });
        }
      }
    }
    // 2. Live inbound FKs of key-changing tables: MySQL/PostgreSQL refuse to
    //    drop a key a constraint depends on. Pre-flight guaranteed every
    //    referencing child is in the inventory (under its live name) and
    //    retargets to the new key, and children run after parents — so their
    //    own `syncForeignKeys` re-adds the constraint.
    /** FK keys dropped here per child (by its name) — named by a later failure on that child. */
    const preDroppedFks = new Map<string, string[]>();
    const preDrop = async (child: TTableFacts, keys: string[]) => {
      await child.readable.dbAdapter.dropForeignKeys!(keys);
      preDroppedFks.set(child.name, [...(preDroppedFks.get(child.name) ?? []), ...keys]);
    };
    if (!safe) {
      for (const t of d.tables) {
        if (!t.diff?.primaryKeyChanged) {
          continue;
        }
        const keysByChild = new Map<string, string[]>();
        for (const fk of t.inboundFks ?? []) {
          keysByChild.set(fk.table, [...(keysByChild.get(fk.table) ?? []), fkKey(fk.fields)]);
        }
        for (const [childName, fkKeys] of keysByChild) {
          const child = d.tableByDbName.get(childName);
          if (child?.readable.dbAdapter.dropForeignKeys) await preDrop(child, fkKeys);
        }
      }
    }

    // 2b. Live inbound FKs over a column whose type changes, from children
    //     that no longer declare them (MySQL refuses the parent's MODIFY
    //     while they are in place, ER 3780): children may run after the
    //     parent, so they are dropped now. Their own FK diff drops them
    //     anyway; a constraint a child still declares is left in place.
    for (const t of d.tables) {
      for (const fk of t.retypedInboundFks ?? []) {
        const child = d.tableByDbName.get(fk.table);
        const key = fkKey(fk.fields);
        if (
          !child ||
          child === t ||
          child.pendingRename ||
          child.planEntry.status === "error" ||
          !child.readable.dbAdapter.dropForeignKeys ||
          preDroppedFks.get(child.name)?.includes(key) ||
          [...child.readable.foreignKeys.values()].some(
            (own) => own.targetTable === t.name && fkKey(fkColumns(own).fields) === key,
          )
        ) {
          continue;
        }
        await preDrop(child, [key]);
      }
    }

    // 3. The ordering walk shared with `plan()`: tables parents-first, each
    //    preceded by the removed tables that block its drop/rebuild (cycle
    //    members defer their FKs to the pass that follows the tables), then
    //    managed views (stale ones were dropped in step 1), the advisory
    //    external-view check, removed views, and the remaining removed
    //    tables children-first. Removed tables in safe mode are retained.
    const deferred: Array<{ readable: AtscriptDbReadable; index: number }> = [];
    const drops: TDropGroupContext = { d, retained, droppedNames };
    /**
     * With `beforeConstraints` data steps pending, every table's index /
     * foreign-key work waits here (by its entry's index) until they ran.
     */
    const constraintWork =
      early.steps.length > 0 ? new Map<number, TDeferredConstraints>() : undefined;
    /** Set when a `beforeConstraints` step failed: the rest of the walk applies nothing new. */
    let failedStep: string | undefined;
    for (const step of this.orderedSteps(d)) {
      this.assertLockHeld(getAbortReason);
      switch (step.kind) {
        case "drop": {
          // After a failed `beforeConstraints` step nothing more is dropped.
          if (safe || failedStep !== undefined) {
            retain(step.group, drops);
          } else {
            entries.push(...(await this.dropRemovedGroup(step.group, drops)));
          }
          break;
        }
        case "table": {
          const t = d.tableByName.get(step.name)!;
          const dependsOn = d.tableDependsOn.get(step.name);
          // An entry discovery already marked as an error issues no DDL:
          // the run reports exactly the plan entry —
          // before the rename, before the FK drops, before the column
          // diff — so nothing is dropped ahead of a failure the plan
          // predicted. Otherwise the executor applies the facts; a DDL
          // failure inside comes back as an error entry (snapshot and hash
          // withheld) and the run continues with the next step.
          const index = entries.length;
          const entry =
            t.planEntry.status === "error"
              ? new SyncEntry(planTableInit(t, safe, dependsOn))
              : await executeSyncTable(t, safe, deps, {
                  deferForeignKeysTo: step.cycle,
                  dependsOn,
                  preDroppedFks: preDroppedFks.get(t.name),
                  deferConstraints: constraintWork && ((work) => constraintWork.set(index, work)),
                });
          // The executor sets `renamedFrom` only once `renameTable` ran; the
          // plan entry carries the pending rename whether or not it ran.
          const renamed = t.planEntry.status !== "error" && entry.renamedFrom !== undefined;
          if (t.pendingRename && !renamed) {
            stillUnderOldName.set(t.name, {
              name: t.pendingRename,
              isView: false,
              schema: t.readable.schema,
            });
          }
          if (step.cycle && !constraintWork) {
            deferred.push({ readable: t.readable, index });
          }
          entries.push(entry);
          break;
        }
        case "deferred-fks": {
          if (constraintWork) {
            // Every table exists with its columns: the `beforeConstraints`
            // steps run now (not after an errored entry — they stay
            // pending), then each table's indexes and foreign keys.
            if (!entries.some((e) => e.status === "error")) {
              try {
                await this.applyDataSteps(early.steps, early.podId, getAbortReason, early.report);
              } catch (error) {
                if (!(error instanceof DataStepFailure)) throw error;
                // The DDL so far stays recorded (tracked list, the snapshots
                // of finished entries); the constraints, views and the hash
                // wait for the next sync, which runs the step again.
                early.failure = error;
                failedStep = `Data step "${error.stepId}" failed: ${(error.error as Error)?.message ?? String(error.error)} — indexes and foreign keys not applied`;
                this.logger.error?.(`[schema-sync] ${failedStep}`);
                for (const index of constraintWork.keys()) {
                  entries[index] = entries[index].withError(failedStep);
                }
                break;
              }
            }
            for (const [index, work] of constraintWork) {
              this.assertLockHeld(getAbortReason);
              entries[index] = await executeTableConstraints(entries[index], work, safe, deps);
            }
            break;
          }
          for (const { readable, index } of deferred) {
            this.assertLockHeld(getAbortReason);
            entries[index] = await executeDeferredForeignKeys(readable, entries[index], deps);
          }
          break;
        }
        case "view": {
          const view = d.views[step.index];
          const planned = d.viewEntries[step.index];
          let msg =
            failedViews.get(view.tableName) ??
            (failedStep === undefined ? undefined : `Not synced: ${failedStep}`);
          if (msg === undefined) {
            const failedUpstream = d.viewSources
              .get(view.tableName)!
              .filter((n) => failedViews.has(n));
            if (failedUpstream.length > 0) {
              msg = `Upstream view ${quoteList(failedUpstream)} failed — "${view.tableName}" was not created over it`;
              this.logger.error?.(`[schema-sync] ${msg}`);
            }
          }
          if (msg === undefined) {
            try {
              entries.push(await executeSyncView(view, planned));
              break;
            } catch (error) {
              msg = this.stepFailed(error, "View sync", view.tableName);
            }
          }
          failedViews.set(view.tableName, msg);
          entries.push(planned.withError(msg));
          break;
        }
        case "external": {
          entries.push(d.externalEntries[step.index]);
          break;
        }
        case "drop-view": {
          const entry = droppedViewEntries.get(step.name);
          if (entry) {
            entries.push(entry);
          }
          break;
        }
      }
    }
    if (safe && retained.length > 0) {
      this.logger.warn?.(
        `[schema-sync] Safe mode: ${retained.map((r) => `"${r.name}"`).join(", ")} no longer in the schema — kept (still tracked; dropped by the next run that executes)`,
      );
    }

    // 4. Store per-table snapshots — but never for a pending entry (desired
    //    work whose DDL was not issued): an error (the DB does not match the
    //    desired schema, and recording the desired snapshot would make the
    //    next run believe the failed DDL succeeded) or work safe mode skipped
    //    (same situation — and on snapshot-based adapters the desired
    //    snapshot would hide the pending change from every later run).
    //    External views are advisory (sync owns no DDL for them) and never
    //    pending, so a missing one does not block persistence or wedge re-runs.
    this.assertLockHeld(getAbortReason);
    for (const e of entries) {
      if (e.status !== "error" && e.skipped.length > 0) {
        const work = e.skipped.map((k) => SKIPPED_LABELS[k]).join(", ");
        this.logger.warn?.(
          `[schema-sync] Safe mode: "${e.name}" — ${work} skipped; the next run without safe applies it`,
        );
      }
    }
    const pending = new Map(entries.filter((e) => e.pending).map((e) => [e.name, e]));
    /** The tables and views whose snapshot is the model's. */
    const stored = new Set<string>();
    for (const readable of allReadables) {
      const entry = pending.get(readable.tableName);
      // With only columns left to drop everything else is done, so it is
      // recorded; the snapshot keeps those columns until they are dropped.
      const onlyDrops = entry?.status === "alter" && entry.skipped.join() === "drop-columns";
      let kept: TTableSnapshot["fields"] = [];
      if (entry && !onlyDrops) continue;
      if (entry && !readable.isView) {
        const old = await this.store.readTableSnapshot(entry.name);
        kept = old?.fields.filter((f) => entry.columnsToDrop.includes(f.physicalName)) ?? [];
      }
      const adapter = readable.dbAdapter;
      const tm = adapter.typeMapper?.bind(adapter);
      const opts = adapter.getDesiredTableOptions?.();
      const snapshot = readable.isView
        ? computeViewSnapshot(readable as AtscriptDbView)
        : computeTableSnapshot(readable, tm, opts);
      if (kept.length > 0) (snapshot as TTableSnapshot).fields.push(...kept);
      await this.store.writeTableSnapshot(readable.tableName, snapshot);
      stored.add(readable.tableName);
    }

    // Clean up snapshots for dropped tables/views (retained ones keep theirs)
    for (const name of droppedNames) {
      await this.store.deleteTableSnapshot(name);
    }

    // Clean up old-name snapshots after renames — not after one that did not
    // run: the object is still under its old name and stays tracked there; nor
    // when another table or view has taken the name
    const currentNames = new Set(allReadables.map((r) => r.tableName));
    for (const readable of allReadables) {
      const oldName = d.tableByName.get(readable.tableName)?.pendingRename ?? readable.renamedFrom;
      if (oldName && !stillUnderOldName.has(readable.tableName) && !currentNames.has(oldName)) {
        await this.store.deleteTableSnapshot(oldName);
      }
    }

    // A table that sync neither made nor completed is not its own: tracked, it
    // would be dropped with its rows once the model is gone
    const notOwn = new Set<string>();
    for (const { name, pendingRename, planEntry, readable } of d.tables) {
      if (d.trackedNames.has(name) || pendingRename) continue;
      if (pending.get(name)?.status !== "error") continue;
      const made =
        planEntry.status === "create" &&
        (await this.space.objectExists(name, readable.schema)) !== false;
      if (!made) notOwn.add(name);
    }

    // Tracking = what sync believes exists: current readables (a pending
    // rename that did not run under its OLD name) + undropped removals
    await this.store.writeTrackedList(
      allReadables.filter((r) => !stillUnderOldName.has(r.tableName) && !notOwn.has(r.tableName)),
      [...retained, ...stillUnderOldName.values()],
    );

    // Persist the schema hash only when nothing failed — an error entry means
    // the DB does not match the desired schema, and a stored hash would make
    // the next boot skip the retry as "up-to-date"; the mark set before the
    // DDL stays, so the model of before syncs again as well. Work safe mode skipped
    // marks it ({@link safeHash}): the next run without `safe` applies it, a
    // safe boot must not re-plan forever, and going back to the model of
    // before syncs again. (Skipped DROPs need no mark: everything desired
    // exists, and the leftovers stay tracked.)
    if ([...pending.values()].some((e) => e.status === "error")) {
      await this.store.markRenamesDone(stored);
    } else {
      await this.store.markFinished(pending.size === 0 ? hash : safeHash(hash));
    }

    return {
      status: entries.some((e) => e.hasErrors) ? "failed" : "synced",
      schemaHash: hash,
      entries,
    };
  }

  /**
   * Drops one removed-table group (a table, or a foreign-key cycle as one
   * operation) and returns its entries. A live inbound FK from outside the
   * removed set blocks the group — error entries, kept tracked — instead of
   * leaving a dangling constraint or cascading. The probe runs at execution
   * time, so an inventory child whose FK to the group was dropped earlier in
   * this run does not block it. Called from the walk for early groups (right
   * before the table they block) and late groups (after the views) alike.
   */
  private async dropRemovedGroup(group: string[], ctx: TDropGroupContext): Promise<SyncEntry[]> {
    const { d, droppedNames } = ctx;
    const dropGroup = group.length > 1 ? group : undefined;
    const failed = (message: (name: string) => string): SyncEntry[] => {
      retain(group, ctx);
      return group.map((name) => {
        const msg = message(name);
        this.logger.error?.(`[schema-sync] ${msg}`);
        return new SyncEntry({ name, status: "error", errors: [msg], dropGroup });
      });
    };

    // Each in its `@db.schema`, as tracked
    const schemas = group.map((name) => d.removedByName.get(name)?.schema);
    const inbounds = await Promise.all(
      group.map((name, i) => this.space.getReferencingForeignKeys(name, schemas[i])),
    );
    const blockers: string[] = [];
    for (const [i, name] of group.entries()) {
      for (const fk of inbounds[i] ?? []) {
        if (!d.removedTableSet.has(fk.table)) {
          blockers.push(`${fk.table}.${fk.fields.join(",")} → ${name}`);
        }
      }
    }
    if (blockers.length > 0) {
      return failed(
        (name) =>
          `Cannot drop "${name}": it is still referenced by ${blockers.join(", ")}. Drop the referencing constraint (or add the table back) and re-run.`,
      );
    }
    try {
      if (group.length === 1) {
        await this.space.dropTableByName(group[0], schemas[0]);
      } else {
        await this.space.dropTablesByName(group, schemas);
      }
    } catch (error) {
      return failed((name) => `Drop of "${name}" failed: ${(error as Error).message}`);
    }
    for (const name of group) {
      droppedNames.add(name);
    }
    return group.map((name) => d.dropEntries.get(name)!);
  }

  /** The error-entry message of a DDL failure inside a view step, logged at error level. */
  private stepFailed(error: unknown, phase: string, name: string): string {
    const msg = `${phase} failed on ${name}: ${(error as Error).message}`;
    this.logger.error?.(`[schema-sync] ${msg}`);
    return msg;
  }

  /**
   * Surfaces the run outcome per the `onError` policy. Reporting must never be
   * silently lost to the NoopLogger default — when no real logger is
   * configured, warnings/errors go to `console` (a production consumer lost
   * months of failed-index errors to the silent default).
   */
  /** The logger for reports a user must see — never swallowed by the NoopLogger default. */
  private get reportLogger(): TGenericLogger {
    return this.logger === NoopLogger ? console : this.logger;
  }

  private reportOutcome(result: TSyncResult, onError: "throw" | "warn" | "silent"): void {
    if (onError === "silent" || result.entries.length === 0) {
      return;
    }
    const out = this.reportLogger;

    const counts = new Map<string, number>();
    for (const entry of result.entries) {
      counts.set(entry.status, (counts.get(entry.status) ?? 0) + 1);
    }
    const summary = [...counts.entries()].map(([status, n]) => `${n} ${status}`).join(", ");
    out.log(`[schema-sync] ${result.status}: ${summary}`);

    const errored = result.entries.filter((e) => e.hasErrors);
    if (errored.length === 0) {
      return;
    }
    const lines = errored.map(
      (e) =>
        `[schema-sync] "${e.name}" ${e.refused ? "refused" : "failed"}: ${e.errors.join("; ") || e.status}`,
    );
    for (const line of lines) {
      out.error(line);
    }
    if (onError === "throw") {
      const verb = result.status === "refused" ? "refused" : "failed";
      throw new Error(
        `[schema-sync] ${errored.length} entr${errored.length === 1 ? "y" : "ies"} ${verb}:\n${lines.join("\n")}`,
      );
    }
  }

  /**
   * Computes a dry-run plan showing what `run()` would do, without executing
   * any DDL. Entries come back in execution order; pre-flight refusals appear
   * as `error` entries (`refused: true`) exactly as `run()` would report them.
   */
  async plan(
    types: readonly TAtscriptAnnotatedType[],
    opts?: Pick<TSyncOptions, "force" | "safe" | "dataSteps">,
  ): Promise<TSyncPlan> {
    const steps = checkDataSteps(opts?.dataSteps);
    const force = opts?.force ?? false;
    const safe = opts?.safe ?? false;
    const resolved = await this.resolveAndHash(types);
    const { hash } = resolved;

    await this.store.ensureControlTable();

    const d = await this.discover(resolved, safe);
    const refusals = this.preflight(d, safe);
    await this.planLiveWork(d, safe);

    const entries = this.buildPlanEntries(d, safe, refusals);
    const pending =
      steps.length > 0 ? (await this.pendingDataSteps(steps)).map((step) => step.id) : undefined;
    const withPending = (plan: TSyncPlan): TSyncPlan =>
      pending ? { ...plan, pendingDataSteps: pending } : plan;

    // Up to date: the hash matches and no entry has an error. The hash alone
    // does not know of a leftover `@db.column.renamed` or a missing external view.
    if (!force && !entries.some((e) => e.hasErrors)) {
      const storedHash = await this.store.readHash();
      if (
        isSynced(storedHash, hash, safe) &&
        !pending?.length &&
        !(await this.anyDrifted(resolved, safe))
      ) {
        return withPending({ status: "up-to-date", schemaHash: hash, entries });
      }
    }

    return withPending({ status: "changes-needed", schemaHash: hash, entries });
  }

  /** Fallback typeMapper for snapshot-based Path B: compares designType directly, skips unions. */
  private resolveTypeMapper(adapter: BaseDbAdapter): (f: TDbFieldMeta) => string {
    return (
      adapter.typeMapper?.bind(adapter) ??
      ((f: TDbFieldMeta) => (f.designType === "union" ? "union" : f.designType))
    );
  }

  /**
   * Populates plan init from a column diff (shared by Path A and Path B).
   *
   * The plan's rule set is canonical: every change the
   * executor cannot apply without DDL it does not have is an `error` entry
   * here, and `executeSyncTable` returns an errored plan entry untouched —
   * so the executor's own copies of these rules are reached only when
   * discovery had no diff (a pending rename whose old name it could not
   * introspect).
   */
  private populatePlanFromDiff(
    diff: TColumnDiff,
    init: TSyncEntryInit,
    readable: AtscriptDbReadable,
    safe: boolean,
  ): void {
    const name = readable.tableName;
    const adapter = readable.dbAdapter;
    init.columnsToAdd = diff.added;
    init.columnsToRename = modelRenames(diff, readable);
    init.typeChanges = describeTypeChanges(diff);
    Object.assign(init, describeNullableDefaults(diff));
    init.derivedChanges = describeDerivedChanges(diff);
    init.columnsToDrop = diff.removed.map((c) => c.name);
    const hasChanges =
      diff.added.length > 0 ||
      diff.renamed.length > 0 ||
      diff.typeChanged.length > 0 ||
      hasDefinitionChanges(diff) ||
      diff.removed.length > 0 ||
      init.derivedChanges.length > 0 ||
      diff.primaryKeyChanged !== undefined;
    if (hasChanges) {
      init.status = "alter";
    }
    // Rename conflicts → error
    if (diff.conflicts.length > 0) {
      init.status = "error";
      init.errors = [
        ...(init.errors ?? []),
        ...diff.conflicts.map((c) => renameConflictMessage(name, c)),
      ];
    }
    // Type changes the adapter cannot apply → error: no `@db.sync.method`
    // on an adapter without in-place modification (MySQL MODIFY COLUMN), a
    // `'drop'` without `dropTable`, a `'recreate'` without `recreateTable`
    // (the executor's type-change branches, in its order).
    if (diff.typeChanged.length > 0 && typeChangeStrategy(readable, diff) === "none") {
      init.status = "error";
      init.errors = [...(init.errors ?? []), ...typeChangeErrors(readable, diff)];
    }
    // Nor a nullable, default or collation change (an adapter without live
    // columns only updates the snapshot)
    if (
      hasDefinitionChanges(diff) &&
      adapter.getExistingColumns &&
      !adapter.supportsColumnModify &&
      !adapter.recreateTable
    ) {
      init.status = "error";
      init.errors = [...(init.errors ?? []), definitionChangeUnsupported(name, diff)];
    }
    // A derived-column rebuild the adapter has no primitives for → error
    // (safe mode skips the rebuild instead, see `safeModeSkips`)
    if (
      init.derivedChanges.length > 0 &&
      !safe &&
      (!adapter.dropColumns || !adapter.syncColumns) &&
      init.status !== "error"
    ) {
      init.status = "error";
      init.errors = [
        ...(init.errors ?? []),
        derivedRebuildUnsupported(
          name,
          init.derivedChanges.map((dc) => dc.column),
        ),
      ];
    }
    // A key rebuild the adapter has no primitive for → error (safe mode
    // skips the rebuild instead, see `safeModeSkips`)
    if (
      diff.primaryKeyChanged &&
      !safe &&
      !adapter.rebuildPrimaryKey &&
      !adapter.recreateTable &&
      init.status !== "error"
    ) {
      init.status = "error";
      init.errors = [...(init.errors ?? []), pkRebuildUnsupported(name, diff.primaryKeyChanged)];
    }
  }

  /**
   * Computes table option diff using DB-first introspection with snapshot fallback.
   * Returns null if the adapter has no table options. `tableName` is the name
   * the table has in the database right now — the OLD name of a pending
   * `@db.table.renamed` (the adapter's bound name is the new one, which does
   * not exist yet); omitted for a table that is not being renamed.
   */
  private async diffTableOptions(
    readable: AtscriptDbReadable,
    tableName?: string,
  ): Promise<TTableOptionDiff | null> {
    const adapter = readable.dbAdapter;
    const desired = adapter.getDesiredTableOptions?.();
    if (!desired || desired.length === 0) {
      return null;
    }

    let existing: TExistingTableOption[];

    if (adapter.getExistingTableOptions) {
      // Primary: live introspection from DB
      existing = await adapter.getExistingTableOptions(tableName);
    } else {
      // Fallback: stored snapshot (tracked under the current name)
      const snapshot = await this.store.readTableSnapshot(tableName ?? readable.tableName);
      existing = snapshot ? snapshotToExistingTableOptions(snapshot as TTableSnapshot) : [];
    }

    if (existing.length === 0) {
      return null;
    }

    const { changed } = computeTableOptionDiff(desired, existing);
    const losing = adapter.rowLosingOptions?.(changed);
    const diff = computeTableOptionDiff(
      desired,
      existing,
      adapter.destructiveOptionKeys?.(changed),
    );
    for (const change of diff.changed) {
      const losesRows = losing?.get(change.key);
      if (losesRows !== undefined) change.losesRows = losesRows;
    }
    return diff;
  }

  // ── Executor deps ──────────────────────────────────────────────────

  private buildExecutorDeps(): TSyncExecutorDeps {
    return {
      logger: this.logger,
      resolveTypeMapper: this.resolveTypeMapper.bind(this),
      tableRenamed: this.store.moveTable.bind(this.store),
    };
  }
}
