/**
 * The languages of SQL Server full-text search. A column is indexed with a
 * language (its word breaker and stop list); a search passes its own
 * (`LANGUAGE <lcid>`) and asks for word forms with `FORMSOF(INFLECTIONAL, …)`.
 */
import { splitFulltextFields } from "@atscript/db";
import type { TDbFulltextLanguage, TDbIndex } from "@atscript/db";

import type { TMssqlExecutor } from "../types";

/** The LCID of each `@db.index.fulltext.language`: `none` is the neutral language (0). */
export const FULLTEXT_LCID: Record<TDbFulltextLanguage, number> = {
  none: 0,
  danish: 1030,
  dutch: 1043,
  english: 1033,
  finnish: 1035,
  french: 1036,
  german: 1031,
  hungarian: 1038,
  italian: 1040,
  // Bokmål: on 2022 and 2025 alike (2068 exists on 2025 only)
  norwegian: 1044,
  portuguese: 2070,
  romanian: 1048,
  russian: 1049,
  spanish: 3082,
  swedish: 1053,
  turkish: 1055,
};

/** The LCID of a group without a language: English, SQL Server's own default. */
export const DEFAULT_LCID = 1033;

/** The languages the server has a word breaker for. */
export const LANGUAGES_SQL = `SELECT "lcid" FROM sys.fulltext_languages`;

/** The system stop words of a language, lower-cased. */
export const STOPWORDS_SQL = `SELECT LOWER("stopword") AS "w" FROM sys.fulltext_system_stopwords WHERE "language_id" = ?`;

/**
 * Whether the LCID of `index` depends on the server's languages: a language
 * is set and it is neither `none` nor `english` (both always exist).
 */
function needsServerLanguages(index: Pick<TDbIndex, "language">): boolean {
  return index.language !== undefined && index.language !== "none" && index.language !== "english";
}

/**
 * The LCID a group is indexed and searched with: its language's, English
 * (1033) when unset, neutral (0) for `none` and for a language the server
 * lacks (`available`; Finnish and Hungarian on SQL Server 2022).
 */
export function groupLcid(
  index: Pick<TDbIndex, "language">,
  available: ReadonlySet<number> | undefined,
): number {
  if (index.language === undefined) return DEFAULT_LCID;
  const lcid = FULLTEXT_LCID[index.language];
  return lcid !== 0 && available && !available.has(lcid) ? 0 : lcid;
}

/**
 * Whether a search of `index` asks for word forms (`FORMSOF(INFLECTIONAL, …)`):
 * a language is set, it is not `none`, and the server has it (`lcid` not 0).
 * Without a language, words match as written.
 */
export function stems(index: Pick<TDbIndex, "language">, lcid: number): boolean {
  return index.language !== undefined && index.language !== "none" && lcid !== 0;
}

/** Whether a group with text members is `none`: the table's one index then has no stop list. */
export function keepsStopwords(indexes: readonly TDbIndex[]): boolean {
  return indexes.some((i) => i.language === "none" && splitFulltextFields(i).text.length > 0);
}

/** Per driver (its key): the server's languages. */
const languageCache = new WeakMap<object, Promise<Set<number>>>();
/** Per driver (its key) and LCID: the stop words. */
const stopwordCache = new WeakMap<object, Map<number, Promise<Set<string>>>>();

/** `read()` kept in `cache` under `key` until it fails. */
function once<K, V>(
  cache: {
    get(key: K): Promise<V> | undefined;
    set(key: K, value: Promise<V>): unknown;
    delete(key: K): unknown;
  },
  key: K,
  read: () => Promise<V>,
): Promise<V> {
  let promise = cache.get(key);
  if (!promise) {
    cache.set(key, (promise = read()));
    promise.catch(() => cache.delete(key));
  }
  return promise;
}

/**
 * The LCIDs of the server's languages, read once per `key` (the driver),
 * when the LCID of one of `indexes` depends on them; else `undefined`.
 */
export async function languagesFor(
  exec: TMssqlExecutor,
  key: object,
  indexes: ReadonlyArray<Pick<TDbIndex, "language">>,
): Promise<Set<number> | undefined> {
  if (!indexes.some(needsServerLanguages)) return undefined;
  return once(
    languageCache,
    key,
    async () => new Set((await exec.all<{ lcid: number }>(LANGUAGES_SQL, [])).map((r) => r.lcid)),
  );
}

/** The system stop words of `lcid`, lower-cased, read once per `key` (the driver) and LCID. */
export function stopwords(exec: TMssqlExecutor, key: object, lcid: number): Promise<Set<string>> {
  let byLcid = stopwordCache.get(key);
  if (!byLcid) stopwordCache.set(key, (byLcid = new Map()));
  return once(
    byLcid,
    lcid,
    async () => new Set((await exec.all<{ w: string }>(STOPWORDS_SQL, [lcid])).map((r) => r.w)),
  );
}
