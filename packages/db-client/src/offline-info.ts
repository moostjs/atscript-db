/** Where an answer comes from, when it is not the server. */
export interface OfflineInfo {
  /** When the server gave it, in epoch milliseconds. */
  fetchedAt: number;
}

/**
 * On a result from the device, hidden: the time as a plain number, because the
 * proxies of Vue give a number through as it is.
 */
const FETCHED_AT = Symbol.for("atscript.fetchedAt");

/**
 * Whether a result of a `Client` comes from the device
 * (`ClientOptions.offline`), and from when it is; `undefined` for an answer of
 * the server. Pass the result itself: the rows of `query()`, the page of
 * `pages()` or its `data`, the row of `one()`, the object of `meta()`. Ask right
 * after the call: a copy (`[...rows]`, `structuredClone(page)`) does not tell it.
 * Nor does a number, as from `count()`.
 *
 * ```ts
 * const page = await orders.pages();
 * const info = offlineInfo(page);
 * if (info) show(`Offline, data from ${new Date(info.fetchedAt).toLocaleTimeString()}`);
 * ```
 */
export function offlineInfo(result: unknown): OfflineInfo | undefined {
  const fetchedAt = (result as Record<symbol, number> | null | undefined)?.[FETCHED_AT];
  return fetchedAt === undefined ? undefined : { fetchedAt };
}

/** @internal */
export function markFromDevice(result: unknown, fetchedAt: number): void {
  for (const at of [result, (result as { data?: unknown } | null)?.data]) {
    if (at !== null && typeof at === "object") {
      // (configurable: else a proxy may not give out anything else than the value itself)
      Object.defineProperty(at, FETCHED_AT, { value: fetchedAt, configurable: true });
    }
  }
}
