/**
 * The argument values of `@db.mongo.timeseries` and
 * `@db.mongo.timeseries.expireAfter`, shared by the compile checks and the
 * adapter.
 */

/** MongoDB's `timeseries.granularity`, finest first. */
export const GRANULARITIES = ["seconds", "minutes", "hours"] as const;
export type TGranularity = (typeof GRANULARITIES)[number];

/**
 * The step between the rows of one key → `granularity` (MongoDB has none
 * coarser than hours).
 */
const STEPS: Readonly<Record<string, TGranularity>> = {
  second: "seconds",
  minute: "minutes",
  hour: "hours",
  day: "hours",
  seconds: "seconds",
  minutes: "minutes",
  hours: "hours",
};

export const TIME_SERIES_STEPS: readonly string[] = Object.keys(STEPS);

/** The `granularity` of a `@db.mongo.timeseries` argument (none: `true`). */
export function granularityOf(step: unknown): TGranularity {
  return STEPS[step as string] ?? "seconds";
}

const UNIT_SECONDS: Readonly<Record<string, number>> = {
  second: 1,
  minute: 60,
  hour: 3600,
  day: 86_400,
};

export const EXPIRE_UNITS: readonly string[] = Object.keys(UNIT_SECONDS);

/** The longest `expireAfter`: MongoDB refuses more seconds than have passed since 1970. */
export const MAX_EXPIRE_SECONDS = 50 * 365 * 86_400;

/** `expireAfterSeconds` of `@db.mongo.timeseries.expireAfter value, unit`. */
export function expireSeconds(value: number, unit: string): number {
  return value * (UNIT_SECONDS[unit] ?? 1);
}
