import type { TDbFieldMeta, TDerivedChangeReason, TIndexChange, TTableOptionDiff } from "../types";

// ── Colors ───────────────────────────────────────────────────────────────

export interface TSyncColors {
  green(s: string): string;
  red(s: string): string;
  cyan(s: string): string;
  yellow(s: string): string;
  bold(s: string): string;
  dim(s: string): string;
  underline(s: string): string;
}

/** How each index change prints: its mark, color and past-tense word. */
const INDEX_CHANGE_STYLE: Record<
  TIndexChange["action"],
  { mark: string; color: "green" | "red" | "yellow"; done: string }
> = {
  add: { mark: "+", color: "green", done: "added" },
  drop: { mark: "-", color: "red", done: "dropped" },
  rebuild: { mark: "~", color: "yellow", done: "rebuilt" },
  rename: { mark: "~", color: "yellow", done: "renamed" },
};

const noColor: TSyncColors = {
  green: (s) => s,
  red: (s) => s,
  cyan: (s) => s,
  yellow: (s) => s,
  bold: (s) => s,
  dim: (s) => s,
  underline: (s) => s,
};

// ── SyncEntry ────────────────────────────────────────────────────────────

export type TSyncEntryStatus = "create" | "alter" | "drop" | "in-sync" | "error";

/**
 * Desired work safe mode did not apply: the primary-key
 * rebuild, the `@db.sync.method 'drop'` recreate of a type change, the
 * recreate a destructive table-option change needs, and nullable/default
 * changes on adapters that need DDL for them.
 */
export type TSyncSkippedWork =
  | "pk-rebuild"
  | "recreate"
  | "table-options"
  | "nullable-defaults"
  /** A foreign-key change that rebuilds the table, which would lose a removed field's column. */
  | "foreign-keys"
  /** The columns of fields the model no longer has ({@link SyncEntry.columnsToDrop}). */
  | "drop-columns"
  /** A derived column's drop + add (kind / expression / type change). */
  | "derived"
  /**
   * A type change over a column a removed table still references: safe
   * mode keeps the removed table, and the change waits for
   * the run that drops it — see {@link TSyncTypeChange.waitsFor}.
   */
  | "retype";

/**
 * One column type change of an entry. `waitsFor` names the
 * removed tables safe mode keeps whose foreign key references the column
 * (or, on a table whose type changes rebuild it, any of its columns): the
 * change is skipped — pending, `skipped` includes `"retype"` — and the next
 * run without `safe` drops those tables first, then applies it.
 */
export interface TSyncTypeChange {
  column: string;
  fromType: string;
  toType: string;
  waitsFor?: string[];
}

/** Whether a type change is pending: it waits for a removed table, or safe mode skipped the recreate. */
export function isPendingTypeChange(
  tc: TSyncTypeChange,
  skipped: readonly TSyncSkippedWork[],
): boolean {
  return !!tc.waitsFor || skipped.includes("recreate");
}

/** `"a", "b"` — names quoted and comma-joined for messages. */
export function quoteList(names: readonly string[]): string {
  return names.map((n) => `"${n}"`).join(", ");
}

/**
 * One derived-column rebuild as plan and run entries report it:
 * `reason` as the column diff classified it, `derived` whether the MODEL side
 * is the derived one (`kind` reads `regular → derived` / `derived → regular`).
 */
export interface TSyncDerivedChange {
  column: string;
  reason: TDerivedChangeReason;
  derived: boolean;
}

/** `regular → derived` / `expression changed` / `type changed`. */
export function derivedChangeLabel(change: TSyncDerivedChange): string {
  if (change.reason === "kind") {
    return change.derived ? "regular → derived" : "derived → regular";
  }
  return change.reason === "expression" ? "expression changed" : "type changed";
}

/** Whether safe mode leaves a table-option change out: it recreates the table, or rows are lost by it. */
export function isSkippedBySafeMode(change: TTableOptionDiff["changed"][number]): boolean {
  return change.destructive || change.losesRows !== undefined;
}

export interface TSyncEntryInit {
  name: string;
  /** 'V' = virtual view, 'M' = materialized view, 'E' = external view, undefined = table */
  viewType?: "V" | "M" | "E";
  status: TSyncEntryStatus;
  syncMethod?: "drop" | "recreate";
  columnsToAdd?: TDbFieldMeta[];
  columnsToRename?: Array<{ from: string; to: string }>;
  typeChanges?: TSyncTypeChange[];
  nullableChanges?: Array<{ column: string; toNullable: boolean }>;
  defaultChanges?: Array<{ column: string; oldDefault?: string; newDefault?: string }>;
  collationChanges?: Array<{ column: string; from: string; to: string }>;
  columnsToDrop?: string[];
  optionChanges?: TTableOptionDiff["changed"];
  fkAdded?: Array<{ fields: string[]; targetTable: string }>;
  fkRemoved?: Array<{ fields: string[]; targetTable: string }>;
  fkChanged?: Array<{ fields: string[]; targetTable: string; details: string }>;
  /**
   * Derived columns the run drops and re-adds (a generated column's
   * expression cannot be altered in place) — kept on the entry when safe
   * mode skipped the rebuild (`skipped` includes `'derived'`).
   */
  derivedChanges?: TSyncDerivedChange[];
  /**
   * Text columns of the legacy single-column union layout whose JSON values
   * the run copies into the columns that replace them, before the old
   * column is dropped (see `planJsonColumnMigration`).
   */
  jsonCopies?: Array<{ from: string; to: string[] }>;
  /**
   * Text columns of that layout becoming JSON columns: their plain-text
   * values are rewritten as JSON strings first.
   */
  jsonified?: string[];
  columnsAdded?: string[];
  columnsRenamed?: string[];
  columnsDropped?: string[];
  recreated?: boolean;
  errors?: string[];
  renamedFrom?: string;
  /**
   * The table's primary-key field set changes. `rebuild: true` when sync
   * rebuilds the key; `false` when the rebuild is skipped (safe mode).
   * `populated: true` when the table has rows — they satisfy
   * the new key; a populated table whose rows do not is refused instead (see
   * `refused`).
   */
  pkChange?: { from: string[]; to: string[]; rebuild: boolean; populated?: boolean };
  /**
   * The work safe mode skipped on this table: `"pk-rebuild"` (`pkChange`
   * kept with `rebuild: false`), `"recreate"` (`typeChanges` kept),
   * `"table-options"` (`optionChanges` kept), `"nullable-defaults"`
   * (`nullableChanges` / `defaultChanges` kept), `"derived"`
   * (`derivedChanges` kept), `"retype"` (the `typeChanges` with
   * `waitsFor`) and `"foreign-keys"` (`fkChanges` kept). Each is pending:
   * later safe runs are up to date, and the next run without `safe`
   * applies it. Printed as `… — skipped (safe mode)`.
   * Identical in the plan and in the run.
   */
  skipped?: ReadonlyArray<TSyncSkippedWork>;
  /**
   * Names of the tables this entry's DDL waits for (FK parents for tables,
   * entry/join tables for views, referencing children for drops).
   * Informational — schema sync already executes in that order.
   */
  dependsOn?: string[];
  /**
   * Present when the table is dropped together with the other members of a
   * foreign-key cycle (one group operation).
   */
  dropGroup?: string[];
  /**
   * `true` when this `error` entry is a pre-flight refusal: schema sync
   * detected a change it cannot apply safely and issued no DDL at all.
   */
  refused?: boolean;
  /**
   * What this view reads that the run changes under it, forcing the view's
   * own drop-and-recreate (its definition is unchanged): managed views the
   * run recreates and tables it rebuilds or retypes. Printed
   * as `· upstream "x" changed`.
   */
  cascadeFrom?: string[];
  /**
   * `true` on a managed view whose own definition changed since the last
   * sync — the reason it is dropped and recreated. Printed as
   * `· definition changed`.
   */
  definitionChanged?: boolean;
  /**
   * Managed indexes created, dropped or rebuilt (definition drift). On a
   * plan entry: what the run's index sync would do to the live table as it
   * is now (before the entry's column changes; not planned for a table the
   * run creates, recreates or renames). On a run entry: what it did — not
   * reported for a created or recreated table. Either marks the entry
   * `alter`.
   */
  indexChanges?: TIndexChange[];
}

export class SyncEntry {
  readonly name: string;
  /** 'V' = virtual view, 'M' = materialized view, 'E' = external view, undefined = table */
  readonly viewType?: "V" | "M" | "E";
  readonly status: TSyncEntryStatus;
  readonly syncMethod?: "drop" | "recreate";

  // Plan fields
  readonly columnsToAdd: TDbFieldMeta[];
  readonly columnsToRename: Array<{ from: string; to: string }>;
  readonly typeChanges: TSyncTypeChange[];
  readonly nullableChanges: Array<{ column: string; toNullable: boolean }>;
  readonly defaultChanges: Array<{ column: string; oldDefault?: string; newDefault?: string }>;
  readonly collationChanges: Array<{ column: string; from: string; to: string }>;
  readonly columnsToDrop: string[];
  readonly optionChanges: TTableOptionDiff["changed"];
  readonly fkAdded: Array<{ fields: string[]; targetTable: string }>;
  readonly fkRemoved: Array<{ fields: string[]; targetTable: string }>;
  readonly fkChanged: Array<{ fields: string[]; targetTable: string; details: string }>;
  /** See {@link TSyncEntryInit.derivedChanges}. */
  readonly derivedChanges: TSyncDerivedChange[];
  /** See {@link TSyncEntryInit.jsonCopies}. */
  readonly jsonCopies: Array<{ from: string; to: string[] }>;
  /** See {@link TSyncEntryInit.jsonified}. */
  readonly jsonified: string[];

  // Result fields
  readonly columnsAdded: string[];
  readonly columnsRenamed: string[];
  readonly columnsDropped: string[];
  readonly recreated: boolean;
  readonly errors: string[];
  readonly renamedFrom?: string;
  /** See {@link TSyncEntryInit.pkChange}. */
  readonly pkChange?: { from: string[]; to: string[]; rebuild: boolean; populated?: boolean };
  /** See {@link TSyncEntryInit.skipped}. */
  readonly skipped: ReadonlyArray<TSyncSkippedWork>;
  /** See {@link TSyncEntryInit.dependsOn}. */
  readonly dependsOn: string[];
  /** See {@link TSyncEntryInit.dropGroup}. */
  readonly dropGroup?: string[];
  /** See {@link TSyncEntryInit.refused}. */
  readonly refused: boolean;
  /** See {@link TSyncEntryInit.cascadeFrom}. */
  readonly cascadeFrom: string[];
  /** See {@link TSyncEntryInit.definitionChanged}. */
  readonly definitionChanged: boolean;
  /** See {@link TSyncEntryInit.indexChanges}. */
  readonly indexChanges: TIndexChange[];

  constructor(init: TSyncEntryInit) {
    this.name = init.name;
    this.viewType = init.viewType;
    this.status = init.status;
    this.syncMethod = init.syncMethod;
    this.columnsToAdd = init.columnsToAdd ?? [];
    this.columnsToRename = init.columnsToRename ?? [];
    this.typeChanges = init.typeChanges ?? [];
    this.nullableChanges = init.nullableChanges ?? [];
    this.defaultChanges = init.defaultChanges ?? [];
    this.collationChanges = init.collationChanges ?? [];
    this.columnsToDrop = init.columnsToDrop ?? [];
    this.optionChanges = init.optionChanges ?? [];
    this.fkAdded = init.fkAdded ?? [];
    this.fkRemoved = init.fkRemoved ?? [];
    this.fkChanged = init.fkChanged ?? [];
    this.derivedChanges = init.derivedChanges ?? [];
    this.jsonCopies = init.jsonCopies ?? [];
    this.jsonified = init.jsonified ?? [];
    this.columnsAdded = init.columnsAdded ?? [];
    this.columnsRenamed = init.columnsRenamed ?? [];
    this.columnsDropped = init.columnsDropped ?? [];
    this.recreated = init.recreated ?? false;
    this.errors = init.errors ?? [];
    this.renamedFrom = init.renamedFrom;
    this.pkChange = init.pkChange;
    this.skipped = init.skipped ?? [];
    this.dependsOn = init.dependsOn ?? [];
    this.dropGroup = init.dropGroup;
    this.refused = init.refused ?? false;
    this.cascadeFrom = init.cascadeFrom ?? [];
    this.definitionChanged = init.definitionChanged ?? false;
    this.indexChanges = init.indexChanges ?? [];
  }

  /**
   * The init object this entry was built from — lets callers derive a
   * modified copy (`new SyncEntry({ ...entry.toInit(), status: "error" })`).
   */
  toInit(): TSyncEntryInit {
    // Every init key is an own enumerable field of the same name; the
    // `destructive` / `hasChanges` / `hasErrors` accessors live on the prototype.
    return { ...this };
  }

  /**
   * This entry as an `error` entry with `msg` appended to its errors — the
   * shape a DDL failure inside the entry's step reports (the planned work is
   * kept, the status says it did not land).
   */
  withError(msg: string): SyncEntry {
    return new SyncEntry({ ...this.toInit(), status: "error", errors: [...this.errors, msg] });
  }

  /**
   * Whether desired work is still pending after this entry — DDL that was
   * not issued because the entry errored or safe mode skipped it (see
   * `skipped`). A pending entry withholds its snapshot and the schema hash,
   * so the next run retries / applies it. External views are advisory and
   * never pending.
   */
  get pending(): boolean {
    return (this.status === "error" && this.viewType !== "E") || this.skipped.length > 0;
  }

  /** Whether this entry involves destructive operations (pending work safe mode skipped is not) */
  get destructive(): boolean {
    if (this.status === "drop") {
      // Dropping virtual/external views is not destructive
      return this.viewType !== "V" && this.viewType !== "E";
    }
    return (
      (this.columnsToDrop.length > 0 && !this.skipped.includes("drop-columns")) ||
      this.typeChanges.some((tc) => !isPendingTypeChange(tc, this.skipped)) ||
      this.recreated ||
      // A primary-key rebuild recreates the table on SQLite and rewrites the
      // key everywhere else; a skipped (safe-mode) change is not destructive.
      this.pkChange?.rebuild === true ||
      // A regular column turning derived (or back) drops stored values; an
      // expression / type change only recomputes.
      (this.derivedChanges.some((dc) => dc.reason === "kind") &&
        !this.skipped.includes("derived")) ||
      (this.optionChanges.some(isSkippedBySafeMode) && !this.skipped.includes("table-options"))
    );
  }

  /** Whether this entry represents any change (not in-sync) */
  get hasChanges(): boolean {
    return this.status !== "in-sync" && this.status !== "error";
  }

  /** Whether this entry has errors */
  get hasErrors(): boolean {
    return this.status === "error" || this.errors.length > 0;
  }

  /** Render this entry for display */
  print(mode: "plan" | "result", colors?: TSyncColors): string[] {
    const c = colors ?? noColor;
    return mode === "plan" ? this.printPlan(c) : this.printResult(c);
  }

  // ── Shared helpers ──────────────────────────────────────────────────

  private labelAndPrefix(c: TSyncColors) {
    return {
      label: c.bold(c.underline(this.name)),
      vp: this.viewType ? `${c.dim(`[${this.viewType}]`)} ` : "",
    };
  }

  private printError(c: TSyncColors, label: string, vp: string): string[] {
    const head = this.refused ? `✖ refused: ${vp}${label}` : `✗ ${vp}${label} — error`;
    return [`  ${c.red(head)}`, ...this.errors.map((err) => `      ${c.red(err)}`)];
  }

  /** `! PK (id) → (code) — rebuild (table is empty)` / `— rebuild (rows satisfy the new key)` / `— skipped (safe mode)` */
  private printPkChange(c: TSyncColors, mode: "plan" | "result"): string[] {
    const pk = this.pkChange;
    if (!pk) {
      return [];
    }
    const cols = `PK (${pk.from.join(", ")}) → (${pk.to.join(", ")})`;
    if (!pk.rebuild) {
      return [`      ${c.yellow(`! ${cols} — skipped (safe mode)`)}`];
    }
    return mode === "plan"
      ? [
          `      ${c.red(`! ${cols} — rebuild (${pk.populated ? "rows satisfy the new key" : "table is empty"})`)}`,
        ]
      : [`      ${c.yellow(`~ ${cols} — rebuilt`)}`];
  }

  /**
   * `! col: t1 → t2 — drop` (plan), `~ col: t1 → t2 — type changed` (result),
   * or `! type col (t1 → t2) — skipped (safe mode)` in plan and result when
   * the `'drop'` recreate was skipped — `— skipped (safe mode: "t" still
   * references it)` when the change waits for a removed table (`waitsFor`).
   */
  private printTypeChanges(c: TSyncColors, mode: "plan" | "result"): string[] {
    return this.typeChanges.map((tc) => {
      if (isPendingTypeChange(tc, this.skipped)) {
        const why = tc.waitsFor
          ? `safe mode: ${quoteList(tc.waitsFor)} still ${tc.waitsFor.length === 1 ? "references" : "reference"} it`
          : "safe mode";
        return `      ${c.yellow(`! type ${tc.column} (${tc.fromType} → ${tc.toType}) — skipped (${why})`)}`;
      }
      if (mode === "result") {
        return `      ${c.yellow(`~ ${tc.column}: ${tc.fromType} → ${tc.toType} — type changed`)}`;
      }
      const action =
        this.status === "error"
          ? " — requires migration"
          : ` — ${this.syncMethod ?? "changed in place, values are converted"}`;
      return `      ${c.red(`! ${tc.column}: ${tc.fromType} → ${tc.toType}${action}`)}`;
    });
  }

  /**
   * `~ col — derived column (expression changed) — drop + add` (plan) /
   * `— rebuilt` (result), or `! … — skipped (safe mode)` when pending.
   */
  private printDerivedChanges(c: TSyncColors, mode: "plan" | "result"): string[] {
    const skipped = this.skipped.includes("derived");
    return this.derivedChanges.map((dc) => {
      const head = `${dc.column} — derived column (${derivedChangeLabel(dc)})`;
      if (skipped) {
        return `      ${c.yellow(`! ${head} — skipped (safe mode)`)}`;
      }
      const line = `${dc.reason === "kind" ? "!" : "~"} ${head} — ${mode === "plan" ? "drop + add" : "rebuilt"}`;
      return `      ${dc.reason === "kind" ? c.red(line) : c.yellow(line)}`;
    });
  }

  /** `- col — drop`, or `! col — drop — skipped (safe mode)` when pending. */
  private printColumnsToDrop(c: TSyncColors): string[] {
    const skipped = this.skipped.includes("drop-columns");
    return this.columnsToDrop.map((col) =>
      skipped
        ? `      ${c.yellow(`! ${col} — drop — skipped (safe mode)`)}`
        : `      ${c.red(`- ${col} — drop`)}`,
    );
  }

  /** `~ addr → addr__street, addr__zip — copy JSON values` / `~ extra — text values as JSON`. */
  private printJsonMigration(c: TSyncColors, mode: "plan" | "result"): string[] {
    const copy = mode === "plan" ? "copy JSON values" : "JSON values copied";
    return [
      ...this.jsonified.map((col) => `      ${c.yellow(`~ ${col} — text values as JSON`)}`),
      ...this.jsonCopies.map(
        (jc) => `      ${c.yellow(`~ ${jc.from} → ${jc.to.join(", ")} — ${copy}`)}`,
      ),
    ];
  }

  /** `~ col — nullable` / `~ col — default a → b` / `~ col — collation a → b`, `— skipped (safe mode)` when pending. */
  private printNullableDefaults(c: TSyncColors): string[] {
    const suffix = this.skipped.includes("nullable-defaults") ? " — skipped (safe mode)" : "";
    return [
      ...this.nullableChanges.map(
        (nc) =>
          `      ${c.yellow(`~ ${nc.column} — ${nc.toNullable ? "nullable" : "non-nullable"}${suffix}`)}`,
      ),
      ...this.defaultChanges.map(
        (dc) =>
          `      ${c.yellow(`~ ${dc.column} — default ${dc.oldDefault ?? "none"} → ${dc.newDefault ?? "none"}${suffix}`)}`,
      ),
      ...this.collationChanges.map(
        (cc) => `      ${c.yellow(`~ ${cc.column} — collation ${cc.from} → ${cc.to}${suffix}`)}`,
      ),
    ];
  }

  /**
   * Plan: `~ option k: a → b`, or `! option k: a → b — requires recreation`
   * for a destructive change. Result: `~ option k: a → b` for an applied
   * change. Both: `! option k: a → b — skipped (safe mode)` when pending. A
   * change that loses rows says so in all of them (`losesRows`).
   */
  private printOptionChanges(c: TSyncColors, mode: "plan" | "result"): string[] {
    const skipped = this.skipped.includes("table-options");
    return this.optionChanges.map((oc) => {
      const lost = oc.losesRows ? ` — ${oc.losesRows}` : "";
      if (skipped && isSkippedBySafeMode(oc)) {
        return `      ${c.red("!")} ${c.cyan(`option ${oc.key}`)}: ${oc.oldValue} → ${oc.newValue}${lost} — skipped (safe mode)`;
      }
      if (mode === "result") {
        return `      ${c.cyan(`~ option ${oc.key}: ${oc.oldValue} → ${oc.newValue}${lost}`)}`;
      }
      const tag = isSkippedBySafeMode(oc) ? c.red("!") : c.yellow("~");
      const action = (oc.destructive ? " — requires recreation" : "") + lost;
      return `      ${tag} ${c.cyan(`option ${oc.key}`)}: ${oc.oldValue} → ${oc.newValue}${action}`;
    });
  }

  /** `+ FK(a) → t — add` / `- … — remove` / `~ … — details` (plan); `added` / `removed` (result). */
  private printForeignKeys(c: TSyncColors, mode: "plan" | "result"): string[] {
    const skipped = this.skipped.includes("foreign-keys") ? " — skipped (safe mode)" : "";
    const [add, remove] = mode === "plan" || skipped ? ["add", "remove"] : ["added", "removed"];
    return [
      ...this.fkAdded.map(
        (fk) =>
          `      ${c.green(`+ FK(${fk.fields.join(",")}) → ${fk.targetTable} — ${add}${skipped}`)}`,
      ),
      ...this.fkRemoved.map(
        (fk) =>
          `      ${c.red(`- FK(${fk.fields.join(",")})${fk.targetTable ? ` → ${fk.targetTable}` : ""} — ${remove}${skipped}`)}`,
      ),
      ...this.fkChanged.map(
        (fk) =>
          `      ${c.yellow(`~ FK(${fk.fields.join(",")}) → ${fk.targetTable} — ${fk.details}${skipped}`)}`,
      ),
    ];
  }

  /** `+ index name — add` / `- … — drop` / `~ … — rebuild` / `rename` (plan); `added` / `dropped` / `rebuilt` / `renamed` (result). */
  private printIndexChanges(c: TSyncColors, mode: "plan" | "result"): string[] {
    return this.indexChanges.map((ic) => {
      const { mark, color, done } = INDEX_CHANGE_STYLE[ic.action];
      return `      ${c[color](`${mark} index ${ic.name} — ${mode === "plan" ? ic.action : done}`)}`;
    });
  }

  /** `· definition changed` — why a managed view is recreated. */
  private printDefinitionChanged(c: TSyncColors): string[] {
    return this.definitionChanged ? [`      ${c.dim("· definition changed")}`] : [];
  }

  /** `· after: a, b` (plan only — the executor already runs in this order). */
  private printDependsOn(c: TSyncColors): string[] {
    if (this.dependsOn.length === 0) {
      return [];
    }
    return [`      ${c.dim(`· after: ${this.dependsOn.join(", ")}`)}`];
  }

  /** `· upstream "x" changed` — why an unchanged view is recreated. */
  private printCascade(c: TSyncColors): string[] {
    return this.cascadeFrom.map((name) => `      ${c.dim(`· upstream "${name}" changed`)}`);
  }

  private printDropGroup(c: TSyncColors): string[] {
    const others = this.dropGroup?.filter((n) => n !== this.name) ?? [];
    if (others.length === 0) {
      return [];
    }
    return [`      ${c.dim(`· dropped with: ${others.join(", ")}`)}`];
  }

  // ── Plan printing ───────────────────────────────────────────────────

  private printPlan(c: TSyncColors): string[] {
    const { label, vp } = this.labelAndPrefix(c);

    if (this.status === "error") {
      return this.printError(c, label, vp);
    }

    if (this.status === "drop") {
      const kind = this.viewType ? "drop view" : "drop table";
      return [
        `  ${c.red(`- ${vp}${label} — ${kind}`)}`,
        ...this.printDependsOn(c),
        ...this.printDropGroup(c),
      ];
    }

    if (this.status === "create") {
      return [
        `  ${c.green(`+ ${vp}${label} — create`)}`,
        ...this.columnsToAdd.map(
          (col) =>
            `      ${c.green(`+ ${col.physicalName} (${col.designType})${col.isPrimaryKey ? " PK" : ""}${col.optional ? " nullable" : ""}${col.derived ? " derived" : ""} — add`)}`,
        ),
        ...this.printDependsOn(c),
        "",
      ];
    }

    if (this.status === "alter") {
      const renameInfo = this.renamedFrom
        ? ` ${c.yellow(`(renamed from ${this.renamedFrom})`)}`
        : "";
      return [
        `  ${c.cyan(`~ ${vp}${label} — alter${renameInfo}`)}`,
        ...this.columnsToAdd.map(
          (col) =>
            `      ${c.green(`+ ${col.physicalName} (${col.designType})${col.derived ? " derived" : ""} — add`)}`,
        ),
        ...this.columnsToRename.map((r) => `      ${c.yellow(`~ ${r.from} → ${r.to} — rename`)}`),
        ...this.printJsonMigration(c, "plan"),
        ...this.printTypeChanges(c, "plan"),
        ...this.printNullableDefaults(c),
        ...this.printDerivedChanges(c, "plan"),
        ...this.printPkChange(c, "plan"),
        ...this.printColumnsToDrop(c),
        ...this.printOptionChanges(c, "plan"),
        ...this.printForeignKeys(c, "plan"),
        ...this.printIndexChanges(c, "plan"),
        ...this.printDefinitionChanged(c),
        ...this.printCascade(c),
        ...this.printDependsOn(c),
        "",
      ];
    }

    return [this.printInSync(c)];
  }

  // ── Result printing ─────────────────────────────────────────────────

  private printResult(c: TSyncColors): string[] {
    const { label, vp } = this.labelAndPrefix(c);

    if (this.status === "error") {
      return this.printError(c, label, vp);
    }

    if (this.status === "drop") {
      const kind = this.viewType ? "dropped view" : "dropped table";
      return [`  ${c.red(`- ${vp}${label} — ${kind}`)}`, ...this.printDropGroup(c)];
    }

    if (this.status === "create") {
      return [
        `  ${c.green(`+ ${vp}${label} — created`)}`,
        ...this.columnsAdded.map((col) => `      ${c.green(`+ ${col} — added`)}`),
        "",
      ];
    }

    const hasChanges =
      this.columnsAdded.length > 0 ||
      this.columnsRenamed.length > 0 ||
      this.columnsDropped.length > 0 ||
      this.optionChanges.length > 0 ||
      this.pkChange !== undefined ||
      this.derivedChanges.length > 0 ||
      this.jsonCopies.length > 0 ||
      this.jsonified.length > 0 ||
      this.typeChanges.length > 0 ||
      this.nullableChanges.length > 0 ||
      this.defaultChanges.length > 0 ||
      this.collationChanges.length > 0 ||
      this.fkAdded.length > 0 ||
      this.fkRemoved.length > 0 ||
      this.fkChanged.length > 0 ||
      this.indexChanges.length > 0 ||
      this.skipped.length > 0;

    // An `alter` entry is never printed as in sync: one whose work left no
    // detail on the entry still prints its `— altered` header.
    if (hasChanges || this.recreated || this.renamedFrom || this.status === "alter") {
      const rlabel = this.recreated ? "recreated" : "altered";
      const renameInfo = this.renamedFrom
        ? ` ${c.yellow(`(renamed from ${this.renamedFrom})`)}`
        : "";
      const color = this.recreated ? (s: string) => c.yellow(s) : (s: string) => c.cyan(s);
      // Applied type / nullable / default / FK changes print in applied
      // wording; the ones safe mode skipped print as skipped, like the plan.
      return [
        `  ${color(`~ ${vp}${label} — ${rlabel}${renameInfo}`)}`,
        ...this.columnsAdded.map((col) => `      ${c.green(`+ ${col} — added`)}`),
        ...this.columnsRenamed.map((col) => `      ${c.yellow(`~ ${col} — renamed`)}`),
        ...this.printJsonMigration(c, "result"),
        ...this.printPkChange(c, "result"),
        ...this.printTypeChanges(c, "result"),
        ...this.printNullableDefaults(c),
        ...this.printDerivedChanges(c, "result"),
        ...this.columnsDropped.map((col) => `      ${c.red(`- ${col} — dropped`)}`),
        ...(this.skipped.includes("drop-columns") ? this.printColumnsToDrop(c) : []),
        ...this.printOptionChanges(c, "result"),
        ...this.printForeignKeys(c, "result"),
        ...this.printIndexChanges(c, "result"),
        ...this.printDefinitionChanged(c),
        ...this.printCascade(c),
        "",
      ];
    }

    const lines = [this.printInSync(c)];
    if (this.errors.length > 0) {
      lines.push(...this.errors.map((err) => `    ${c.red(`Error: ${err}`)}`));
    }
    return lines;
  }

  // ── Shared ──────────────────────────────────────────────────────────

  private printInSync(c: TSyncColors): string {
    const prefix = this.viewType ? `${c.dim(`[${this.viewType}]`)} ` : "";
    return `  ${c.green("✓")} ${prefix}${c.bold(this.name)} ${c.dim("— in sync")}`;
  }
}
