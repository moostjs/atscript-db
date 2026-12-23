import {
  DbError,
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
  if (use === "sync") await finishRecreate(host);
  let live = await liveCollection(db, tableName);
  if (live && use === "sync") return;
  if (!live) {
    const copy = copyNameOf(tableName);
    if (await liveCollection(db, copy)) {
      throw new Error(
        `[db.mongo] Time series "${tableName}" is being recreated: its rows are in "${copy}" until schema sync has finished`,
      );
    }
    host.log("createCollection", tableName, createOptions);
    try {
      await db.createCollection(tableName, createOptions);
      return;
    } catch (error) {
      if (serverErrorCode(error) !== NAMESPACE_EXISTS) throw error;
      live = await liveCollection(db, tableName);
    }
  }
  const found = live?.options?.timeseries;
  const { time, key } = host.series!;
  if (found?.timeField === time && found.metaField === key) return;
  const wanted = `a time series over "${time}"${key === undefined ? "" : ` by "${key}"`}`;
  const is = found
    ? `one over "${found.timeField}"${found.metaField === undefined ? "" : ` by "${found.metaField}"`}`
    : `an ordinary collection`;
  throw new Error(
    `[db.mongo] Collection "${tableName}" is ${is}, the model declares ${wanted} — run schema sync`,
  );
}

const NAMESPACE_EXISTS = 48;

// ── Table options ───────────────────────────────────────────────────────────

/** The table options schema sync compares: one form for the model's and the live collection's. */
function tableOptions(
  time: string,
  key: string | undefined,
  granularity: string,
  expireAfter: number | undefined,
): TExistingTableOption[] {
  return [
    { key: "timeseries", value: "true" },
    { key: "timeseries.time", value: time },
    { key: "timeseries.key", value: key ?? "" },
    { key: "timeseries.granularity", value: granularity },
    { key: "timeseries.expireAfter", value: String(expireAfter ?? "off") },
  ];
}

export function desiredSeriesOptions(series: TSeriesOptions): TExistingTableOption[] {
  return tableOptions(series.time, series.key, series.granularity, series.expireAfter);
}

/** The live collection's series options, recognised by the options MongoDB lists for it. */
export function liveSeriesOptions(live: Document | undefined): TExistingTableOption[] {
  const { timeseries, expireAfterSeconds } = (live ?? {}) as NonNullable<
    TLiveCollection["options"]
  >;
  if (!timeseries) return [{ key: "timeseries", value: "false" }];
  // (a collection made by hand with bucket spans of its own has no granularity)
  const { timeField, metaField, granularity = "custom" } = timeseries;
  return tableOptions(timeField, metaField, granularity, expireAfterSeconds);
}

type TOptionChange = Pick<
  NonNullable<TSyncChanges["options"]>["changed"][number],
  "key" | "oldValue" | "newValue"
>;

/** The changes MongoDB makes only in a new collection: all but the expiry and a coarser granularity. */
export function needsNewSeries({ key, oldValue, newValue }: TOptionChange): boolean {
  if (key === "timeseries.expireAfter") return false;
  if (key !== "timeseries.granularity") return key.startsWith("timeseries");
  const from = GRANULARITIES.indexOf(oldValue as TGranularity);
  return from < 0 || GRANULARITIES.indexOf(newValue as TGranularity) < from;
}

/** Changes the expiry and the granularity in place — one command each: MongoDB takes no two at once. */
export async function applySeriesOptions(
  host: TSeriesHost,
  changes: readonly TOptionChange[],
): Promise<void> {
  for (const { key, newValue } of changes) {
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
 */
export async function seriesSyncRefusals(
  host: TSeriesHost,
  { diff, options, renamedFrom, syncMethod, safe }: TSyncChanges,
  crossesArray: (path: string) => boolean,
): Promise<string[]> {
  const { tableName, series } = host;
  const live = await liveCollection(host.db, renamedFrom ?? tableName);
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
  if (live && renamedFrom === undefined) {
    const leftover = await leftoverCopy(host);
    if (leftover) return [leftover];
  }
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
  if (syncMethod) return [];
  for (const change of options?.changed ?? []) {
    if (change.destructive) {
      copies.push(`${change.key} ${change.oldValue || "none"} → ${change.newValue || "none"}`);
    }
  }
  if (copies.length === 0) return [];
  return [
    `Time series "${tableName}" needs a new collection (${copies.join(", ")}) — add @db.sync.method "recreate" to copy its rows into one`,
  ];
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
  const live = (await liveCollection(db, tableName))?.options;
  const from = live?.timeseries;
  if (
    stages.length === 0 &&
    from?.timeField === series.time &&
    from.metaField === series.key &&
    from.granularity === series.granularity
  ) {
    return;
  }
  const leftover = await leftoverCopy(host);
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
  await finishRecreate(host);
}

/**
 * The second half of {@link recreateSeries}, also for a run that stopped
 * there: the table is gone and its copy holds every row, so the copy's rows
 * become the table. The copy may be of a model that has changed since: the
 * table gets the copy's options first, and this model's if they differ.
 */
async function finishRecreate(host: TSeriesHost): Promise<void> {
  const { db, tableName } = host;
  const copy = copyNameOf(tableName);
  if (await liveCollection(db, tableName)) return;
  const made = (await liveCollection(db, copy))?.options?.timeseries;
  if (!made) return;
  const { timeField, metaField, granularity } = made;
  const spec = { timeField, ...(metaField && { metaField }), ...(granularity && { granularity }) };
  await copyRows(host, copy, tableName, spec, []);
  // (`$out` takes no expiry)
  await applySeriesOptions(host, [{ key: "timeseries.expireAfter", oldValue: "", newValue: "" }]);
  await db.collection(copy).drop();
  await recreateSeries(host);
}

/**
 * What to do about a copy that an earlier recreate left next to the table, or
 * `undefined`. Only a person can decide: rows written to the table during the
 * recreate are in one of the two only. So the rows are compared (`_id` is
 * copied), and dropping is suggested for the copy alone, when the table has
 * every row of it.
 */
async function leftoverCopy({ db, tableName }: TSeriesHost): Promise<string | undefined> {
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
  return missing === 0
    ? `${left}: "${tableName}" has every row of it — drop "${copy}" and run schema sync again`
    : `${left}, and ${missing} of its ${rows} rows are not in "${tableName}": they were written while the table was recreated, or were deleted from it or expired since — copy those that still belong there into "${tableName}" by hand, then drop "${copy}" and run schema sync again`;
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
