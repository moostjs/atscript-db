import {
  DbError,
  type TDbFieldMeta,
  type TDbTimeSeries,
  type TExistingTableOption,
  type TSyncChanges,
} from "@atscript/db";
import type { Db, Document } from "mongodb";

import { serverErrorCode } from "./mongo-errors";
import {
  expireSeconds,
  GRANULARITIES,
  granularityOf,
  type TGranularity,
} from "./timeseries-options";

/**
 * A `@db.mongo.timeseries` table on the server: its time as a BSON date, its
 * collection's options, and the copy that replaces a collection whose options
 * MongoDB cannot change in place.
 */

// ── The time of a row ───────────────────────────────────────────────────────

/** The largest epoch milliseconds a date holds, either side of 1970. */
const MAX_TIME = 8.64e15;

/** The storage format of a series' time: epoch milliseconds in the API, a BSON date in the document. */
export function seriesTimeFormat(path: string): {
  toStorage: (value: unknown) => unknown;
  fromStorage: (value: unknown) => unknown;
} {
  return {
    toStorage: (value) => (value instanceof Date ? value : seriesTimeDate(value, path)),
    fromStorage: seriesTimeNumber,
  };
}

/** A time as the date it is stored as; `INVALID_QUERY` for a value that is no whole millisecond. */
export function seriesTimeDate(value: unknown, path: string): Date {
  if (!Number.isInteger(value) || Math.abs(value as number) > MAX_TIME) {
    throw new DbError("INVALID_QUERY", [
      { path, message: `Expected a time in epoch milliseconds, got ${JSON.stringify(value)}` },
    ]);
  }
  return new Date(value as number);
}

/** A stored time as epoch milliseconds; any other value as is. */
export function seriesTimeNumber(value: unknown): unknown {
  return value instanceof Date ? value.getTime() : value;
}

// ── The collection ──────────────────────────────────────────────────────────

/** What the model asks of the collection, by document field. */
export interface TSeriesOptions {
  time: string;
  key?: string;
  granularity: TGranularity;
  /** `expireAfterSeconds`; `undefined`: rows are kept. */
  expireAfter?: number;
}

export function seriesOptionsOf(
  series: TDbTimeSeries,
  metadata: ReadonlyMap<string, unknown>,
  documentPath: (field: string) => string,
): TSeriesOptions {
  const expire = metadata.get("db.mongo.timeseries.expireAfter") as
    | { value: number; unit: string }
    | undefined;
  return {
    time: documentPath(series.time),
    key: series.key === undefined ? undefined : documentPath(series.key),
    granularity: granularityOf(metadata.get("db.mongo.timeseries")),
    expireAfter: expire && expireSeconds(expire.value, expire.unit),
  };
}

function timeseriesSpec({ time, key, granularity }: TSeriesOptions) {
  return {
    timeField: time,
    ...(key === undefined ? {} : { metaField: key }),
    granularity,
  };
}

/** `createCollection` options of a series. */
export function seriesCreateOptions(series: TSeriesOptions): Document {
  return {
    timeseries: timeseriesSpec(series),
    ...(series.expireAfter === undefined ? {} : { expireAfterSeconds: series.expireAfter }),
  };
}

/** What the functions below need of the adapter. */
export interface TSeriesHost {
  readonly db: Db;
  readonly tableName: string;
  readonly series: TSeriesOptions | undefined;
  readonly log: (...args: unknown[]) => void;
}

interface TLiveCollection {
  name: string;
  type?: string;
  options?: {
    timeseries?: { timeField: string; metaField?: string; granularity?: string };
    expireAfterSeconds?: number;
  };
}

async function liveCollection(db: Db, name: string): Promise<TLiveCollection | undefined> {
  const [found] = await db.listCollections({ name }, { nameOnly: false }).toArray();
  return found as TLiveCollection | undefined;
}

/** Where a recreate keeps the rows between dropping the old collection and filling the new one. */
const copyNameOf = (tableName: string) => `${tableName}__recreate`;

/**
 * The collection that holds the table's rows: the table itself or, when it is
 * missing, the copy of a recreate that stopped after dropping it. Schema sync
 * compares the model with that one, as finishing the recreate brings it back.
 */
export async function rowsCollection(
  db: Db,
  tableName: string,
): Promise<TLiveCollection | undefined> {
  const live = await liveCollection(db, tableName);
  if (live) return live;
  const copy = await liveCollection(db, copyNameOf(tableName));
  return copy?.options?.timeseries ? copy : undefined;
}

/** What stands under the name when it is not the model's series. */
function otherThanSeries(live: TLiveCollection, series: TSeriesOptions): string | undefined {
  const found = live.options?.timeseries;
  if (!found) return "an ordinary collection";
  if (found.timeField === series.time && found.metaField === series.key) return undefined;
  return `a time series ${overBy(found.timeField, found.metaField)}`;
}

const overBy = (time: string, key: string | undefined) =>
  `over "${time}"${key === undefined ? "" : ` by "${key}"`}`;

/**
 * Whether the series is on the server. Anything else under its name is an
 * error, for a read as for a write: a filter on the time finds nothing in an
 * ordinary collection.
 */
export async function seriesExists({ db, tableName, series }: TSeriesHost): Promise<boolean> {
  const live = await liveCollection(db, tableName);
  if (!live) return false;
  const other = otherThanSeries(live, series!);
  if (other === undefined) return true;
  const wanted = `a time series ${overBy(series!.time, series!.key)}`;
  const message = `[db.mongo] Collection "${tableName}" is ${other}, the model declares ${wanted} — run schema sync`;
  throw new DbError("SCHEMA_MISMATCH", [{ path: "", message }]);
}

/**
 * Whether the collection is not what the model says although it was synced:
 * something else than the series, or nothing, is under its name, or it has
 * another expiry. A matching schema hash tells none of this. An expiry that
 * loses rows is not for a `safe` run to set.
 */
export async function isSeriesDrifted(
  { db, tableName, series }: TSeriesHost,
  safe: boolean,
): Promise<boolean> {
  if (!series) return false;
  const live = await liveCollection(db, tableName);
  if (!live || otherThanSeries(live, series) !== undefined) return true;
  const [oldValue, newValue] = [live.options?.expireAfterSeconds, series.expireAfter].map(
    expiryValue,
  );
  const change = { key: "timeseries.expireAfter", oldValue, newValue };
  return oldValue !== newValue && !(safe && rowLosingSeriesOptions(series, [change]).size > 0);
}

/**
 * Before a series is dropped: drops the copy that an unfinished recreate left
 * of it, which would bring the old rows back.
 */
export async function dropSeriesCopy(db: Db, tableName: string): Promise<void> {
  const rows = await rowsCollection(db, tableName);
  if (!rows?.options?.timeseries) return;
  const copy = await liveCollection(db, copyNameOf(tableName));
  if (copy?.options?.timeseries) await db.collection(copy.name).drop();
}

/**
 * Creates the collection when it is missing — two processes may do so at the
 * same moment: the one that comes second reads what the first one made.
 * Otherwise MongoDB would make an ordinary collection of the first insert.
 * `use` tells what for: `"write"` refuses a collection that is not this series,
 * `"sync"` leaves the comparison to schema sync and finishes a recreate that
 * stopped halfway ({@link finishRecreate}).
 */
export async function ensureSeriesCollection(
  host: TSeriesHost,
  createOptions: Document,
  use: "write" | "sync",
): Promise<void> {
  const { db, tableName } = host;
  if (use === "sync") {
    await finishRecreate(host);
    if (await liveCollection(db, tableName)) return;
  } else if (await seriesExists(host)) {
    return;
  }
  const copy = copyNameOf(tableName);
  if (await liveCollection(db, copy)) {
    throw new Error(
      `[db.mongo] Time series "${tableName}" is being recreated: its rows are in "${copy}" until schema sync has finished`,
    );
  }
  host.log("createCollection", tableName, createOptions);
  try {
    await db.createCollection(tableName, createOptions);
  } catch (error) {
    if (serverErrorCode(error) !== NAMESPACE_EXISTS) throw error;
    await seriesExists(host);
  }
}

const NAMESPACE_EXISTS = 48;

// ── Table options ───────────────────────────────────────────────────────────

/** The table options schema sync compares: one form for the model's and the live collection's. */
const expiryValue = (seconds: number | undefined) => String(seconds ?? "off");

function tableOptions(
  time: string,
  key: string | undefined,
  granularity: string,
  expireAfter: number | undefined,
): TExistingTableOption[] {
  return [
    { key: "collection", value: "time series" },
    { key: "timeseries.time", value: time },
    { key: "timeseries.key", value: key ?? "" },
    { key: "timeseries.granularity", value: granularity },
    { key: "timeseries.expireAfter", value: expiryValue(expireAfter) },
  ];
}

export function desiredSeriesOptions(series: TSeriesOptions): TExistingTableOption[] {
  return tableOptions(series.time, series.key, series.granularity, series.expireAfter);
}

/** The live collection's series options, recognised by the options MongoDB lists for it. */
export async function liveSeriesOptions(
  db: Db,
  tableName: string,
): Promise<TExistingTableOption[]> {
  const live = await rowsCollection(db, tableName);
  if (!live) return [];
  const { timeseries, expireAfterSeconds } = live.options ?? {};
  if (!timeseries) return [{ key: "collection", value: ORDINARY }];
  // (a collection made by hand with bucket spans of its own has no granularity)
  const { timeField, metaField, granularity = "custom" } = timeseries;
  const options = tableOptions(timeField, metaField, granularity, expireAfterSeconds);
  if (live.name !== tableName) options[0].value = `"${live.name}" of an unfinished recreate`;
  return options;
}

const ORDINARY = "ordinary";

type TOptionChange = Pick<
  NonNullable<TSyncChanges["options"]>["changed"][number],
  "key" | "oldValue" | "newValue"
>;

/**
 * The changes MongoDB makes only in a new collection: all but the expiry, a
 * coarser granularity, and the end of a recreate that stopped.
 */
export function needsNewSeries({ key, oldValue, newValue }: TOptionChange): boolean {
  if (key === "timeseries.expireAfter") return false;
  if (key === "collection") return oldValue === ORDINARY;
  if (key !== "timeseries.granularity") return true;
  const from = GRANULARITIES.indexOf(oldValue as TGranularity);
  return from < 0 || GRANULARITIES.indexOf(newValue as TGranularity) < from;
}

/** The changes after which MongoDB deletes rows: a shorter expiry, or one where there was none. */
export function rowLosingSeriesOptions(
  { expireAfter }: TSeriesOptions,
  changed: readonly TOptionChange[],
): Map<string, string> {
  if (expireAfter === undefined) return new Map();
  const lost = changed.filter(
    // (`Number("off")` is no number: every row was kept)
    ({ key, oldValue }) =>
      (key === "collection" && oldValue === ORDINARY) ||
      (key === "timeseries.expireAfter" && !(Number(oldValue) <= expireAfter)),
  );
  const sentence = `MongoDB deletes the rows older than ${spanText(expireAfter)}, starting within a minute`;
  return new Map(lost.map(({ key }) => [key, sentence]));
}

/** Seconds in the largest unit that holds them exactly. */
function spanText(seconds: number): string {
  const units = [
    ["day", 86_400],
    ["hour", 3600],
    ["minute", 60],
    ["second", 1],
  ] as const;
  const [unit, size] = units.find(([, s]) => seconds % s === 0)!;
  const n = seconds / size;
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** Finishes a recreate that stopped, and changes the expiry and the granularity in place — one command each: MongoDB takes no two at once. */
export async function applySeriesOptions(
  host: TSeriesHost,
  changes: readonly TOptionChange[],
): Promise<void> {
  for (const { key, newValue } of changes) {
    if (key === "collection") {
      await finishRecreate(host);
      continue;
    }
    const change =
      key === "timeseries.granularity"
        ? { timeseries: { granularity: newValue } }
        : { expireAfterSeconds: host.series!.expireAfter ?? "off" };
    host.log("collMod", host.tableName, change);
    await host.db.command({ collMod: host.tableName, ...change });
  }
}

/**
 * Why schema sync leaves the live collection alone. MongoDB cannot change the
 * stored rows of a series, nor its time, key or finer steps: each of those
 * copies every row into a new collection, which `@db.sync.method` allows.
 * `required`: the fields that cannot hold null.
 */
export async function seriesSyncRefusals(
  host: TSeriesHost,
  changes: TSyncChanges,
  required: readonly TDbFieldMeta[],
  crossesArray: (path: string) => boolean,
): Promise<string[]> {
  const { diff, options, renamedFrom, syncMethod, safe } = changes;
  const { tableName, series } = host;
  const live =
    series && renamedFrom === undefined
      ? await rowsCollection(host.db, tableName)
      : await liveCollection(host.db, renamedFrom ?? tableName);
  const isSeries = live?.type === "timeseries";
  if (!isSeries && !series) return [];
  if (isSeries && !series) {
    return [
      `"${tableName}" is a time series collection but the model is not @db.mongo.timeseries — move its rows by hand, or name the table differently`,
    ];
  }
  if (isSeries && renamedFrom !== undefined) {
    return [
      `Time series "${renamedFrom}" cannot be renamed to "${tableName}": MongoDB does not rename a time series collection — remove @db.table.renamed and copy the rows into the new table`,
    ];
  }
  if (live?.name === tableName) {
    const leftover = await leftoverCopy(host, live);
    if (leftover) return [leftover];
  }
  const changed = options?.changed ?? [];
  const missing = live && (await missingInRows(host, live, changes, required));
  if (missing) return [missing];
  const copies = isSeries
    ? [
        ...(diff?.renamed ?? []).map((r) => `"${r.oldName}" renamed to "${r.field.physicalName}"`),
        ...(safe ? [] : (diff?.removed ?? [])).map((c) => `"${c.name}" removed`),
        ...(diff?.added ?? [])
          .filter((f) => f.defaultValue?.kind === "value")
          .map((f) => `"${f.physicalName}" added with a default`),
      ]
    : [];
  const inArray = isSeries
    ? [
        ...(diff?.renamed ?? []).map((r) => r.field),
        ...(diff?.added ?? []).filter((f) => f.defaultValue?.kind === "value"),
      ].filter((f) => crossesArray(f.path))
    : [];
  if (inArray.length > 0) {
    return [
      `Rows of time series "${tableName}" cannot be changed inside an array ("${inArray[0]!.path}") — declare the field without a rename or a default`,
    ];
  }
  if (syncMethod) {
    // The new collection would take every option of the model at once
    const left = changed.filter((c) => c.destructive || c.losesRows !== undefined);
    const rewrites = copies.length > 0 || (diff?.typeChanged.length ?? 0) > 0;
    if (!safe || !rewrites || left.length === 0) return [];
    return [
      `Safe mode leaves out ${left.map((c) => c.key).join(", ")} of time series "${tableName}", but its rows are copied into a new collection by the same sync, which takes all options — run it without safe mode`,
    ];
  }
  if (!isSeries && changed.length > 0) {
    return [
      `"${tableName}" is an ordinary collection, the model declares a time series — add @db.sync.method "recreate" to copy its rows into one`,
    ];
  }
  for (const change of changed) {
    if (change.destructive) {
      copies.push(`${change.key} ${change.oldValue || "none"} → ${change.newValue || "none"}`);
    }
  }
  if (copies.length === 0) return [];
  return [
    `Time series "${tableName}" needs a new collection (${copies.join(", ")}) — add @db.sync.method "recreate" to copy its rows into one`,
  ];
}

/**
 * The time and the key have a value in every stored row, or a declared rename puts them
 * there — a recreate would leave them empty otherwise, and lose the old ones.
 * So are the required fields of an object key. Only the rows can tell: a field
 * that an earlier sync added is missing in the rows of before. They are asked
 * when the time or the key moves, or something changes inside the key.
 */
async function missingInRows(
  { db, tableName, series }: TSeriesHost,
  live: TLiveCollection,
  { diff, options, renamedFrom }: TSyncChanges,
  required: readonly TDbFieldMeta[],
): Promise<string | undefined> {
  const { time, key } = series!;
  const { timeField, metaField } = live.options?.timeseries ?? {};
  const inKey = (name: string) => key !== undefined && (name === key || name.startsWith(`${key}.`));
  const changedFields = [
    ...(diff?.added ?? []),
    ...[...(diff?.renamed ?? []), ...(diff?.nullableChanged ?? [])].map((c) => c.field),
  ];
  const keyChanges = key !== metaField || changedFields.some((f) => inKey(f.physicalName));
  for (const { physicalName: name } of required) {
    if (!(name === time ? time !== timeField : keyChanges && inKey(name))) continue;
    const rename = diff?.renamed.find(
      ({ field: { physicalName: to } }) => name === to || name.startsWith(`${to}.`),
    );
    const oldName = rename && rename.oldName + name.slice(rename.field.physicalName.length);
    // (`null` matches a missing field too; a stored null moves with a rename)
    const lacking = oldName
      ? { $or: [{ [oldName]: { $type: "null" } }, { [oldName]: { $exists: false }, [name]: null }] }
      : { [name]: null };
    if (!(await db.collection(live.name).findOne(lacking))) continue;

    const what = name === time ? "time" : "key";
    const isCopy = live.name !== (renamedFrom ?? tableName);
    const isNew = diff?.added.some((f) => f.physicalName === name);
    const old = options?.changed.find((c) => c.key === `timeseries.${what}`)?.oldValue;
    const byHand = "move the rows that lack it, or drop the collection, by hand";
    const declare = `declare @db.column.renamed "${old || "<old name>"}" on it if it is that field under a new name; otherwise ${byHand}`;
    const advice = () => {
      if (oldName) return `so is "${oldName}", its old name: ${byHand}`;
      if (!diff) {
        return `run schema sync with the model the rows were written with, then ${declare}`;
      }
      if (isCopy && !isNew) return "run schema sync with the model of that recreate";
      if (name !== time && name !== key) {
        return `@db.column.renamed does not reach into an object: keep the old name, or ${byHand}`;
      }
      return isNew
        ? declare
        : `@db.column.renamed fills a field only in the sync that adds it: ${byHand}`;
    };
    const where = isCopy
      ? `the rows of "${live.name}", left of a recreate that did not finish`
      : "stored rows";
    return `The ${what} "${name}" of time series "${tableName}" is missing or null in ${where} — ${advice()}`;
  }
  return undefined;
}

// ── Recreate ────────────────────────────────────────────────────────────────

/** Whether the table is a time series on the server too — once a recreate that stopped halfway is finished. */
export async function isLiveSeries(host: TSeriesHost): Promise<boolean> {
  if (host.series === undefined) return false;
  await finishRecreate(host);
  return (await liveCollection(host.db, host.tableName))?.type === "timeseries";
}

/**
 * Replaces the collection by one with the model's options, its rows passed
 * through `stages`. MongoDB neither renames a series nor changes one's options
 * by `$out`, so the rows go into a second series first — which also proves
 * that every row has a time — and from there into the new one. The old
 * collection is dropped only once the copy is complete; a run that stops after
 * that is finished by the next one ({@link finishRecreate}). Without
 * `stages`, a collection that already has the options stays as it is.
 */
export async function recreateSeries(host: TSeriesHost, stages: Document[] = []): Promise<void> {
  const { db, tableName } = host;
  const series = host.series!;
  await finishRecreate(host);
  const live = await liveCollection(db, tableName);
  const setExpiry = () =>
    applySeriesOptions(host, [{ key: "timeseries.expireAfter", oldValue: "", newValue: "" }]);
  const from = live?.options?.timeseries;
  if (
    stages.length === 0 &&
    from?.timeField === series.time &&
    from.metaField === series.key &&
    from.granularity === series.granularity
  ) {
    return setExpiry();
  }
  const leftover = await leftoverCopy(host, live);
  if (leftover) throw new Error(`[db.mongo] ${leftover}`);
  const pipeline: Document[] = [...stages];
  if (from && from.timeField !== series.time) {
    // The old time is an ordinary number from here on
    const old = `$${from.timeField}`;
    pipeline.push({
      $set: {
        [from.timeField]: {
          $cond: [{ $eq: [{ $type: old }, "date"] }, { $toDouble: old }, old],
        },
      },
    });
  }
  pipeline.push({ $set: { [series.time]: { $toDate: { $toLong: `$${series.time}` } } } });
  await copyRows(host, tableName, copyNameOf(tableName), timeseriesSpec(series), pipeline);
  host.log("drop", tableName);
  await db.collection(tableName).drop();
  // (`$out` takes no expiry)
  await finishRecreate(host, setExpiry);
}

/**
 * The second half of {@link recreateSeries}, also for a run that stopped
 * there: the table is gone and its copy holds every row, so the copy's rows
 * become the table, with the copy's options: it may be of a model that has
 * changed since. What differs from this model, the expiry too, is an option
 * change like any other ({@link rowsCollection}).
 */
async function finishRecreate(host: TSeriesHost, filled?: () => Promise<void>): Promise<void> {
  const { db, tableName } = host;
  const copy = copyNameOf(tableName);
  if (await liveCollection(db, tableName)) return;
  const made = (await liveCollection(db, copy))?.options?.timeseries;
  if (!made) return;
  const { timeField, metaField, granularity } = made;
  const spec = { timeField, ...(metaField && { metaField }), ...(granularity && { granularity }) };
  await copyRows(host, copy, tableName, spec, []);
  await filled?.();
  await db.collection(copy).drop();
}

/**
 * What to do about a copy that an earlier recreate left next to the table, or
 * `undefined`. Only a person can decide: rows written to the table during the
 * recreate are in one of the two only. So the rows are compared (`_id` is
 * copied), and dropping is suggested for the copy alone, when the table has
 * every row of it. An ordinary collection that shares no row with the copy was
 * made by a writer, between the drop and the copy back.
 */
async function leftoverCopy(
  { db, tableName }: TSeriesHost,
  live: TLiveCollection | undefined,
): Promise<string | undefined> {
  const copy = copyNameOf(tableName);
  if (!(await liveCollection(db, copy))) return undefined;
  const [found] = await db
    .collection(copy)
    .aggregate<{ rows: number; missing: number }>(
      [
        { $project: { _id: 1, copied: { $literal: 1 } } },
        {
          $unionWith: {
            coll: tableName,
            pipeline: [{ $project: { _id: 1, stored: { $literal: 1 } } }],
          },
        },
        { $group: { _id: "$_id", copied: { $sum: "$copied" }, stored: { $max: "$stored" } } },
        // (a row without an `_id` cannot be compared: it counts as missing)
        {
          $set: {
            missing: {
              $cond: [{ $and: [{ $gt: ["$_id", null] }, { $eq: ["$stored", 1] }] }, 0, "$copied"],
            },
          },
        },
        { $group: { _id: null, rows: { $sum: "$copied" }, missing: { $sum: "$missing" } } },
      ],
      { allowDiskUse: true },
    )
    .toArray();
  const { rows, missing } = found ?? { rows: 0, missing: 0 };
  const left = `"${copy}" is left of a recreate of "${tableName}" that did not finish`;
  if (missing === 0) {
    return `${left}: "${tableName}" has every row of it — drop "${copy}" and run schema sync again`;
  }
  if (missing === rows && !live?.options?.timeseries) {
    return `${left} and holds the rows of the series; "${tableName}" is an ordinary collection that a write made meanwhile — move its rows elsewhere, drop "${tableName}" and run schema sync again, then insert those rows`;
  }
  return `${left}, and ${missing} of its ${rows} rows are not in "${tableName}": they were written while the table was recreated, or were deleted from it or expired since — copy those that still belong there into "${tableName}" by hand, then drop "${copy}" and run schema sync again`;
}

async function copyRows(
  { db, log }: TSeriesHost,
  from: string,
  to: string,
  timeseries: Document,
  pipeline: Document[],
): Promise<void> {
  const out = { db: db.databaseName, coll: to, timeseries };
  log("aggregate ($out)", from, "→", to, pipeline);
  await db
    .collection(from)
    .aggregate([...pipeline, { $out: out }], { allowDiskUse: true })
    .toArray();
}
