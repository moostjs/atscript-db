/** Where an answer comes from, when it is not the server. */
export interface OfflineInfo {
  /** When the server gave it, in epoch milliseconds. */
  fetchedAt: number;
}

const fromDevice = new WeakMap<object, OfflineInfo>();

/**
 * Whether a result of a `Client` comes from the device
 * (`ClientOptions.offline`), and from when it is; `undefined` for an answer of
 * the server. Pass the result itself: the rows of `query()`, the page of
 * `pages()`, the row of `one()`, the object of `meta()`. A number, as from
 * `count()`, tells nothing.
 *
 * ```ts
 * const page = await orders.pages();
 * const info = offlineInfo(page);
 * if (info) show(`Offline, data from ${new Date(info.fetchedAt).toLocaleTimeString()}`);
 * ```
 */
export function offlineInfo(result: unknown): OfflineInfo | undefined {
  return fromDevice.get(result as object);
}

/** @internal */
export function markFromDevice(result: unknown, fetchedAt: number): void {
  if (result !== null && typeof result === "object") fromDevice.set(result, { fetchedAt });
}
