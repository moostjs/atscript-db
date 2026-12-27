import { ClientError, TransportError } from "./client-error";
import type { CopyAt, TableCopy } from "./offline-rows";
import type { MetaResponse, OfflineAnswer, OfflineRead, OfflineStoreLike } from "./types";

export type { OfflineAnswer, OfflineRead, OfflineStoreLike } from "./types";

/** Options of {@link createOfflineStore}. */
export interface OfflineStoreOptions {
  /** Data older than this is never shown, and is deleted. In milliseconds; default 7 days. */
  maxAge?: number;
  /** How much is kept, in bytes: the oldest goes first. Default 20 MB. */
  maxSize?: number;
  /**
   * A whole table (`@db.http.offline 'all'`) is loaded again when it is used and
   * its copy is older than this. In milliseconds; default one hour.
   */
  refreshAfter?: number;
  /**
   * Name of the database in the browser; default `"atscript-offline"`. For two
   * apps on the same origin.
   */
  name?: string;
}

/** The store of {@link createOfflineStore}. */
export interface OfflineStore extends OfflineStoreLike {
  /**
   * Says who is signed in: the user id, together with the tenant if the user can
   * change it. From now on answers are kept for this user. Call it after sign-in,
   * and when the app starts with a user who is signed in already.
   *
   * `null`, at sign-out, deletes everything, for all tabs. So does another user,
   * before anything of theirs is kept. An answer that was asked for before and
   * arrives later is not kept. Works without a network, and never rejects.
   *
   * A 401 of the server deletes everything too: the session is over.
   */
  setUser(id: string | null): Promise<void>;
}

/** More rows than this are not kept as a whole table. */
const MAX_ROWS = 5000;
const DAY = 86_400_000;

/** Whom the data belongs to: one record, shared by all tabs. */
interface TState {
  user: string | null;
  /** Counts the changes of the user. Who began before the last one neither reads nor writes. */
  turn: number;
  /** The hash of the user that the server names, from the first answer that has one. */
  owner?: string;
}

/** One kept answer. */
interface TEntry {
  key: string;
  text: string;
  fetchedAt: number;
  size: number;
}

type TKept = Omit<TEntry, "size">;

/**
 * Keeps what the server answers, for the time without a network. Give it to the
 * clients, and tell it who is signed in:
 *
 * ```ts
 * export const offline = createOfflineStore();
 * const orders = new Client<typeof Order>("/orders", { offline });
 *
 * await offline.setUser(user.id); // after sign-in: from now on something is kept
 * await offline.setUser(null); // at sign-out: everything is deleted
 * ```
 *
 * Kept is `/meta` of every table, and the rows of those with `@db.http.offline`.
 * The data lies in IndexedDB, not encrypted. Where there is none (on a server, in
 * some private windows) the store does nothing.
 */
export function createOfflineStore(options?: OfflineStoreOptions): OfflineStore {
  return new Store(options);
}

class Store implements OfflineStore {
  private readonly _db: Database;
  private readonly _maxAge: number;
  private readonly _maxSize: number;
  private readonly _refreshAfter: number;
  /** The turn this tab takes part in: at first that of the user who was signed in last. */
  private _turn: Promise<number | undefined>;
  /** Only after `setUser` in this tab: before, the server may answer to somebody else. */
  private _keeps = false;
  /** Bytes written since the last clean-up. */
  private _written = 0;
  /** When to look again whether the whole table under this key is there and new enough. */
  private readonly _nextLook = new Map<string, number>();

  constructor(options: OfflineStoreOptions = {}) {
    this._maxAge = options.maxAge ?? 7 * DAY;
    this._maxSize = options.maxSize ?? 20_000_000;
    this._refreshAfter = options.refreshAfter ?? 3_600_000;
    this._db = new Database(options.name ?? "atscript-offline");
    this._turn = this._db.run("readwrite", async (state, entries) => {
      await this._cleanUp(entries);
      return (await stateOf(state))?.turn;
    });
  }

  async setUser(id: string | null): Promise<void> {
    const user = id || null;
    this._keeps = user !== null;
    this._nextLook.clear();
    this._turn = this._db.run("readwrite", async (state, entries) => {
      const before = await stateOf(state);
      if (user !== null && before?.user === user) return before.turn;
      const turn = (before?.turn ?? 0) + 1;
      entries.clear();
      state.put({ user, turn } satisfies TState, STATE);
      return turn;
    });
    if ((await this._turn) === undefined && (await this._db.exists())) {
      console.warn("[atscript] The offline data on this device could not be deleted or changed.");
    }
  }

  async read(read: OfflineRead): Promise<OfflineAnswer> {
    const turn = this._turn;
    try {
      const answer = await read.ask();
      this._received(read, answer, turn);
      return answer;
    } catch (error) {
      const status = error instanceof ClientError ? error.status : 0;
      if (status === 401 || status === 403 || status === 404)
        void this._refused(read, status, turn);
      const unanswered =
        (error instanceof TransportError && !error.aborted) || (status >= 502 && status <= 504);
      const found = unanswered && read.fallback ? await this._find(read, turn) : undefined;
      if (!found) throw error;
      return found;
    }
  }

  /** Keeps an answer of the server, if it may be kept, and checks whom it is for. */
  private _received(read: OfflineRead, answer: OfflineAnswer, turn: Store["_turn"]): void {
    const keep = this._keeps && (read.endpoint === "meta" || !!answer.rows);
    // As text now: the caller may change the object
    const text = keep && isObject(answer.value) ? JSON.stringify(answer.value) : undefined;
    if (text === undefined && !answer.owner) return;
    void this._put(text && { key: keyOf(read), text, fetchedAt: Date.now() }, answer.owner, turn);
    if (keep && answer.rows === "all") void this._keepTable(read, read.path, turn);
  }

  /** Stores `kept` for the user of `turn`. An `owner` who is somebody else empties the store. */
  private _put(
    kept: TKept | "" | undefined,
    owner: string | undefined,
    turn: Store["_turn"],
  ): Promise<unknown> {
    return this._during(turn, "readwrite", async (state, entries, now) => {
      if (owner !== undefined && now.owner !== undefined && owner !== now.owner) {
        this._keeps = false;
        entries.clear();
        state.put({ user: null, turn: now.turn + 1 } satisfies TState, STATE);
        return;
      }
      // (once the server names the user, an answer to nobody is not theirs)
      if (!kept || !this._keeps || (now.owner !== undefined && owner === undefined)) return;
      if (owner !== now.owner) {
        // The first answer with a name: what came without one may be anybody's
        entries.clear();
        state.put({ ...now, owner } satisfies TState, STATE);
      }
      const size = new Blob([kept.text]).size;
      entries.put({ ...kept, size } satisfies TEntry);
      this._written += size;
      if (this._written > this._maxSize / 10) await this._cleanUp(entries);
    });
  }

  /**
   * The server does not give this any more: neither does the device. A 401 says that
   * the session is over: then nothing at all stays.
   */
  private _refused(read: OfflineRead, status: number, turn: Store["_turn"]): Promise<unknown> {
    const table = keyOf(read, WHOLE_TABLE);
    if (status === 401) this._nextLook.clear();
    else this._nextLook.set(table, Date.now() + 60_000);
    return this._during(turn, "readwrite", (_state, entries) => {
      if (status === 401) {
        entries.clear();
        return;
      }
      entries.delete(keyOf(read));
      entries.delete(table);
      if (status === 403 && read.endpoint !== "meta") {
        const rows = keyOf(read, "").replace(/[^\n]*\n$/, ""); // in every language
        entries.delete(IDBKeyRange.bound(rows, `${rows}\uffff`));
      }
    });
  }

  /** The kept answer to `read`, or one from the whole table: whichever is newer. */
  private async _find(read: OfflineRead, turn: Store["_turn"]): Promise<OfflineAnswer | undefined> {
    const seen = await this._get(keyOf(read), turn);
    const table =
      read.endpoint === "meta" ? undefined : await this._get(keyOf(read, WHOLE_TABLE), turn);
    if (table && !(seen && seen.fetchedAt > table.fetchedAt)) {
      let { fetchedAt } = table;
      const copyAt: CopyAt = async (path) => {
        const other = await this._get(keyOf({ ...read, path }, WHOLE_TABLE), turn);
        if (other) fetchedAt = Math.min(fetchedAt, other.fetchedAt);
        return other && (JSON.parse(other.text) as TableCopy);
      };
      try {
        const { answerFromCopy } = await import("./offline-rows");
        const copy = JSON.parse(table.text) as TableCopy;
        const value = await answerFromCopy(copy, read.endpoint, copyAt);
        if (value !== undefined) return { value, fetchedAt };
      } catch {
        // the code to search with is not on the device
      }
    }
    return seen && { value: JSON.parse(seen.text), fetchedAt: seen.fetchedAt };
  }

  /** Loads the whole table served at `path`, and those that its rows refer to, when it is time to. */
  private async _keepTable(read: OfflineRead, path: string, turn: Store["_turn"]): Promise<void> {
    const key = keyOf({ ...read, path }, WHOLE_TABLE);
    const now = Date.now();
    if ((this._nextLook.get(key) ?? 0) > now) return;
    this._nextLook.set(key, now + this._refreshAfter);
    try {
      // The code that reads the table: now, while there is a network
      const { relatedTables } = await import("./offline-rows");
      const before = await this._get(key, turn);
      if (before && before.fetchedAt + this._refreshAfter > now) {
        this._nextLook.set(key, before.fetchedAt + this._refreshAfter);
        return;
      }
      const meta = (await read.ask("meta", path)).value as MetaResponse;
      const { value: count } = await read.ask("query?$count", path);
      const {
        value: rows,
        rows: mark,
        owner,
      } = await read.ask(`query?$limit=${MAX_ROWS + 1}`, path);
      if (mark !== "all" || !Array.isArray(rows)) return;
      if (rows.length > MAX_ROWS) {
        console.warn(
          `[atscript] ${path} has ${String(count)} rows. With @db.http.offline 'all' a table can have ${MAX_ROWS}: ` +
            "only what the user has seen is kept.",
        );
        await this._during(turn, "readwrite", (_state, entries) => entries.delete(key));
        return;
      }
      // (a server with a limit of its own answered a part)
      if (rows.length < (count as number)) return;
      const text = JSON.stringify({ meta, rows } satisfies TableCopy);
      await this._put({ key, text, fetchedAt: now }, owner, turn);
      await Promise.all(relatedTables(meta).map((other) => this._keepTable(read, other, turn)));
    } catch {
      this._nextLook.delete(key); // tried again with the next read
    }
  }

  private async _get(key: string, turn: Store["_turn"]): Promise<TEntry | undefined> {
    const entry = await this._during(turn, "readonly", (_state, entries) =>
      result<TEntry | undefined>(entries.get(key)),
    );
    return entry && entry.fetchedAt + this._maxAge > Date.now() ? entry : undefined;
  }

  /** Runs `work` in one transaction, if the user of `turn` is still the one of the store. */
  private async _during<R>(
    turn: Store["_turn"],
    mode: IDBTransactionMode,
    work: (state: IDBObjectStore, entries: IDBObjectStore, now: TState) => R | Promise<R>,
  ): Promise<R | undefined> {
    const mine = await turn;
    if (mine === undefined) return undefined;
    return this._db.run(mode, async (state, entries) => {
      const now = await stateOf(state);
      return now?.user && now.turn === mine ? work(state, entries, now) : undefined;
    });
  }

  /** Deletes what is too old, and the oldest beyond the size. */
  private _cleanUp(entries: IDBObjectStore): Promise<void> {
    this._written = 0;
    const oldest = Date.now() - this._maxAge;
    // (some room is left, so that not every answer cleans up)
    const room = this._maxSize * 0.9;
    let sum = 0;
    return new Promise((done, fail) => {
      const request = entries.index("age").openKeyCursor(null, "prev");
      request.onerror = () => fail(request.error!);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          done();
          return;
        }
        const [fetchedAt, size] = cursor.key as [number, number];
        sum += size;
        if (sum > room || fetchedAt <= oldest) entries.delete(cursor.primaryKey);
        cursor.continue();
      };
    });
  }
}

const STATE = "state";
/** Stands for an endpoint in the key of a whole table. */
const WHOLE_TABLE = "*";

/** `rows` or `meta`, the table, the language, the endpoint. */
function keyOf(read: OfflineRead, endpoint = read.endpoint): string {
  const kind = endpoint === "meta" ? "meta" : "rows";
  return [kind, read.baseUrl + read.path, read.locale ?? "", endpoint].join("\n");
}

function stateOf(state: IDBObjectStore): Promise<TState | undefined> {
  return result<TState | undefined>(state.get(STATE));
}

function isObject(value: unknown): value is object {
  return value !== null && typeof value === "object";
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((done, fail) => {
    request.onsuccess = () => done(request.result);
    request.onerror = () => fail(request.error!);
  });
}

/** The IndexedDB database with the two stores `state` and `entries`. */
class Database {
  private _open?: Promise<IDBDatabase | undefined>;

  constructor(private readonly _name: string) {}

  async exists(): Promise<boolean> {
    return (await this._opened()) !== undefined;
  }

  /**
   * Runs `work` in one transaction and waits until it is written. `undefined`
   * when there is no database or it fails: the app goes on without the store.
   */
  async run<R>(
    mode: IDBTransactionMode,
    work: (state: IDBObjectStore, entries: IDBObjectStore) => R | Promise<R>,
  ): Promise<R | undefined> {
    // Browsers close a connection now and then (a tab in the background): once more with a new one
    for (let attempt = 0; attempt < 2; attempt++) {
      const db = await this._opened();
      if (!db) return undefined;
      try {
        const tx = db.transaction(["state", "entries"], mode);
        const written = new Promise<void>((done, fail) => {
          tx.oncomplete = () => done();
          tx.onabort = () => fail(tx.error!);
        });
        const [value] = await Promise.all([
          work(tx.objectStore("state"), tx.objectStore("entries")),
          written,
        ]);
        return value;
      } catch {
        this._open = undefined;
      }
    }
    return undefined;
  }

  private _opened(): Promise<IDBDatabase | undefined> {
    return (this._open ??= new Promise((done) => {
      try {
        const request = indexedDB.open(this._name, 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore("state");
          const entries = request.result.createObjectStore("entries", { keyPath: "key" });
          entries.createIndex("age", ["fetchedAt", "size"]);
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onclose = () => (this._open = undefined);
          db.onversionchange = () => {
            db.close();
            this._open = undefined;
          };
          done(db);
        };
        request.onerror = () => done(undefined);
      } catch {
        done(undefined); // no IndexedDB here
      }
    }));
  }
}
