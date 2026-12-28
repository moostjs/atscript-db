import { ClientError, TransportError } from "./client-error";
import type { CopyAt, TableCopy } from "./offline-rows";
import type { MetaResponse, OfflineAnswer, OfflineRead, OfflineStoreLike } from "./types";

export type { OfflineAnswer, OfflineRead, OfflineStoreLike } from "./types";

/** Options of {@link createOfflineStore}. */
export interface OfflineStoreOptions {
  /** Data older than this is never shown, and is deleted. In milliseconds; default 7 days. */
  maxAge?: number;
  /**
   * How much is kept, in bytes: the oldest goes first. Default 20 MB. One answer
   * or whole table is kept only up to a quarter of it.
   */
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
   * and at each start of the app when the server has said who is signed in: `null`
   * if nobody is.
   *
   * `null`, at sign-out, deletes everything, for all tabs. So does another user,
   * before anything of theirs is kept. An answer that was asked for before and
   * arrives later is not kept. Works without a network, and never rejects. Wait
   * for it before you leave the page.
   *
   * A 401 of the server, to any request of a client, is a sign-out too: nothing
   * is kept until the next `setUser`.
   */
  setUser(id: string | null): Promise<void>;
}

/** More rows than this are not kept as a whole table. */
const MAX_ROWS = 5000;
const MINUTE = 60_000;
const DAY = 86_400_000;

/** One change of the user. */
interface TSession {
  user: string | null;
  /**
   * Tells this change from every other one. Who began in another turn neither
   * reads nor writes. By chance and not counted: a deleted database would begin
   * to count again.
   */
  turn: number;
}

/** Whom the data in the database belongs to: one record, shared by all tabs. */
interface TState extends TSession {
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
  private readonly _session: Session;
  private readonly _maxAge: number;
  private readonly _maxSize: number;
  private readonly _refreshAfter: number;
  /** The turn this tab takes part in: at first that of the user who was signed in last. `undefined`: in none. */
  private _turn: Promise<number | undefined>;
  /** Only after `setUser` in this tab: before, the server may answer to somebody else. */
  private _keeps = false;
  /** Bytes written since the last clean-up. */
  private _written = 0;
  /** When to look again whether the whole table under this key is there and new enough. */
  private _nextLook = new Map<string, number>();

  constructor(options: OfflineStoreOptions = {}) {
    this._maxAge = options.maxAge ?? 7 * DAY;
    this._maxSize = options.maxSize ?? 20_000_000;
    this._refreshAfter = options.refreshAfter ?? 3_600_000;
    const name = options.name ?? "atscript-offline";
    this._db = new Database(name);
    this._session = new Session(name);
    this._turn = this._db
      .run("readwrite", async (state, entries) => {
        const last = await stateOf(state);
        if (this._counts(last)) {
          await this._cleanUp(entries);
          return last.turn;
        }
        entries.clear();
        return undefined;
      })
      // (without the database a 401 must still end this session)
      .then((turn) => turn ?? this._session.last()?.turn);
  }

  async setUser(id: string | null): Promise<void> {
    const user = id || null;
    this._keeps = user !== null;
    this._nextLook = new Map();
    this._turn = this._change(user);
    await this._turn;
  }

  sent(): (status: number) => void {
    const turn = this._turn;
    return (status) => {
      if (status === 401) void this._close(turn);
    };
  }

  /** The session of `turn` is over: nothing is read or kept until the next `setUser`. */
  private async _close(turn: Store["_turn"]): Promise<void> {
    if (this._turn === turn) this._turn = Promise.resolve(undefined);
    const mine = await turn;
    if (mine !== undefined) await this._change(null, mine);
  }

  /**
   * Makes `user` the one of the store, with `from` only if that turn still
   * counts. First in the session, at once and for all tabs: from here on the data
   * of anybody else is not read, whatever becomes of the page or the database.
   * Then the database follows the session. So the last call counts, whichever tab
   * writes first.
   */
  private async _change(user: string | null, from?: number): Promise<number | undefined> {
    const next: TSession = { user, turn: Math.random() };
    const last = this._session.last();
    const goesOn = last?.user === user;
    if (last !== undefined) {
      if (from !== undefined && last?.turn !== from) return undefined;
      if (!goesOn) this._session.set(next);
    }
    const written = await this._db.run("readwrite", async (state, entries) => {
      const before = await stateOf(state);
      let now: TSession | null | undefined = this._session.last();
      if (now === undefined) {
        // No localStorage: only the database knows
        if (from !== undefined && before?.turn !== from) return undefined;
        now = before?.user === user ? before : next;
      }
      now ??= { ...next, user: null };
      if (before?.turn !== now.turn) {
        entries.clear();
        state.put(now, STATE);
      }
      return now.turn;
    });
    if (last === undefined) return written;
    return goesOn ? last.turn : next.turn;
  }

  /** Whether `state` is that of a user who is signed in. */
  private _counts(state: TState | undefined): state is TState {
    const last = this._session.last();
    return !!state?.user && (last === undefined || last?.turn === state.turn);
  }

  async read(read: OfflineRead): Promise<OfflineAnswer> {
    const turn = this._turn;
    // (as it is now: before `setUser` nobody knows whose answer it will be)
    const keeps = this._keeps;
    try {
      const answer = await read.ask();
      this._received(read, answer, turn, keeps);
      return answer;
    } catch (error) {
      this._failed(read, error, turn);
      const found = read.fallback && isUnanswered(error) ? await this._find(read, turn) : undefined;
      if (!found) throw error;
      return found;
    }
  }

  /** Keeps an answer of the server, if it may be kept, and checks whom it is for. */
  // oxlint-disable-next-line max-params
  private _received(
    read: OfflineRead,
    answer: OfflineAnswer,
    turn: Store["_turn"],
    keeps: boolean,
  ): void {
    const keep = keeps && this._keeps && (read.endpoint === "meta" || !!answer.rows);
    // As text now: the caller may change the object
    const text = keep && isObject(answer.value) ? JSON.stringify(answer.value) : undefined;
    if (text === undefined && !answer.owner) return;
    void this._put(keyOf(read), text, Date.now(), answer.owner, turn);
    if (keep && answer.rows === "all") void this._keepTable(read, read.path, turn);
  }

  /**
   * Stores `text`, if there is one, for the user of `turn`. An `owner` who is
   * somebody else closes the store.
   */
  private _put(
    key: string,
    text: string | undefined,
    fetchedAt: number,
    owner: string | undefined,
    turn: Store["_turn"],
  ): Promise<unknown> {
    return this._during(turn, "readwrite", async (state, entries, now) => {
      if (owner !== undefined && now.owner !== undefined && owner !== now.owner) {
        void this._close(turn);
        return;
      }
      // (once the server names the user, an answer to nobody is not theirs)
      if (text === undefined || !this._keeps || (now.owner !== undefined && owner === undefined))
        return;
      if (owner !== now.owner) {
        // The first answer with a name: what came without one may be anybody's
        entries.clear();
        state.put({ ...now, owner } satisfies TState, STATE);
      }
      const size = sizeOf(key, text);
      if (this._isTooLarge(size)) {
        entries.delete(key); // what was kept before is not the answer any more
        return;
      }
      entries.put({ key, text, fetchedAt, size } satisfies TEntry);
      this._written += size;
      if (this._written > this._maxSize / 10) await this._cleanUp(entries);
    });
  }

  /** One entry of this size would push out too many others. */
  private _isTooLarge(size: number): boolean {
    return size > this._maxSize / 4;
  }

  /** What the server does not give any more, the device does not give either. */
  private _failed(read: OfflineRead, error: unknown, turn: Store["_turn"]): void {
    // (a 401 is seen in `sent`)
    const status = error instanceof ClientError ? error.status : 0;
    if (status === 403 || status === 404) void this._refused(read, status, turn);
  }

  /**
   * A 403, and any refusal of `/meta`, is about the table: all its rows go. A 404
   * is about this answer, and about the whole table if that still has what was
   * asked for. In every language: the others answer for this one.
   */
  private async _refused(read: OfflineRead, status: number, turn: Store["_turn"]): Promise<void> {
    if (status === 403 || read.endpoint === "meta") {
      this._nextLook.set(keyOf(read, WHOLE_TABLE), Date.now() + MINUTE);
      await this._during(turn, "readwrite", (_state, entries) => {
        entries.delete(allLanguages(read));
        entries.delete(allLanguages(read, ""));
      });
      return;
    }
    for (const one of [read, ...(await this._inOtherLanguages(read, turn))]) {
      const wholeTable = keyOf(one, WHOLE_TABLE);
      const table = await this._tableHas(one, turn);
      if (table) this._nextLook.set(wholeTable, Date.now() + MINUTE);
      await this._during(turn, "readwrite", (_state, entries) => {
        entries.delete(keyOf(one));
        if (table) entries.delete(wholeTable);
      });
    }
  }

  /** `read` in each other language in which something of the table is kept. */
  private async _inOtherLanguages(read: OfflineRead, turn: Store["_turn"]): Promise<OfflineRead[]> {
    const keys = await this._during(turn, "readonly", (_state, entries) =>
      result(entries.getAllKeys(allLanguages(read))),
    );
    const locales = new Set((keys as string[] | undefined)?.map((key) => key.split("\n")[2]!));
    locales.delete(read.locale ?? "");
    return [...locales].map((locale) => ({ ...read, locale }));
  }

  /** Whether the kept whole table has an answer to `read`, whatever fields it asks for. */
  private async _tableHas(read: OfflineRead, turn: Store["_turn"]): Promise<boolean> {
    const table = await this._get(keyOf(read, WHOLE_TABLE), turn);
    if (!table) return false;
    try {
      const { answerFromCopy } = await import("./offline-rows");
      const [what] = read.endpoint.split(/[?&]\$/);
      const copy = JSON.parse(table.text) as TableCopy;
      return (await answerFromCopy(copy, what!, async () => undefined)) !== undefined;
    } catch {
      return true; // cannot tell: it is loaded again
    }
  }

  /** The kept answer to `read`, else the newest one that is kept in another language. */
  private async _find(read: OfflineRead, turn: Store["_turn"]): Promise<OfflineAnswer | undefined> {
    const found = await this._findIn(read, turn);
    if (found) return found;
    const isMeta = read.endpoint === "meta";
    // What the copy in this language does not have may be deleted: only something newer counts
    const copy = isMeta ? undefined : await this._get(keyOf(read, WHOLE_TABLE), turn);
    const others = await this._inOtherLanguages(read, turn);
    const answers = await Promise.all(others.map((other) => this._findIn(other, turn)));
    const [newest] = answers
      .filter((answer) => !!answer && answer.fetchedAt! > (copy?.fetchedAt ?? 0))
      .sort((a, b) => b!.fetchedAt! - a!.fetchedAt!);
    // The texts for errors would be added to those of the language on the page, and stay
    if (isMeta && newest) delete (newest.value as { type?: { $i18n?: unknown } }).type?.$i18n;
    return newest;
  }

  /** The kept answer to `read` in its language, or one from the whole table: whichever is newer. */
  private async _findIn(
    read: OfflineRead,
    turn: Store["_turn"],
  ): Promise<OfflineAnswer | undefined> {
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
    const tooLarge = keyOf({ ...read, path }, TOO_LARGE);
    const now = Date.now();
    const nextLook = this._nextLook; // (another one after `setUser`)
    if ((nextLook.get(key) ?? 0) > now) return;
    nextLook.set(key, now + this._refreshAfter);
    const ask = async (endpoint: string): Promise<OfflineAnswer> => {
      try {
        return await read.ask(endpoint, path);
      } catch (error) {
        this._failed({ ...read, path, endpoint }, error, turn);
        throw error;
      }
    };
    try {
      // The code that reads the table: now, while there is a network
      const { relatedTables } = await import("./offline-rows");
      if (!(await this._during(turn, "readonly", () => true))) return; // nobody to keep it for
      const before = await this._get(key, turn);
      if (before && before.fetchedAt + this._refreshAfter > now) {
        nextLook.set(key, before.fetchedAt + this._refreshAfter);
        return;
      }
      if (await this._get(tooLarge, turn)) return;
      const meta = (await ask("meta")).value as MetaResponse;
      const { value, rows: mark, owner } = await ask(`pages?$page=1&$size=${MAX_ROWS}`);
      const { data, count } = value as { data?: unknown[]; count?: number };
      if (mark !== "all" || !Array.isArray(data) || count === undefined) return;
      const text = JSON.stringify({ meta, rows: data });
      if (count > MAX_ROWS || this._isTooLarge(sizeOf(key, text))) {
        const reason =
          count > MAX_ROWS
            ? `has ${count} rows, more than ${MAX_ROWS}`
            : "is larger than a quarter of maxSize";
        console.warn(
          `[atscript] ${path} ${reason}: with @db.http.offline 'all' it cannot be kept as a whole, ` +
            "only what the user has seen is kept.",
        );
        // Remembered, so that not every start of the app loads it in vain
        await this._put(tooLarge, "", now, owner, turn);
        await this._during(turn, "readwrite", (_state, entries) => entries.delete(key));
        return;
      }
      // (a server with a limit of its own answered a part)
      if (data.length !== count) return;
      await this._put(key, text, now, owner, turn);
      await Promise.all(relatedTables(meta).map((other) => this._keepTable(read, other, turn)));
    } catch {
      // Not with each read again: the server may refuse the size, or count requests
      nextLook.set(key, now + Math.max(this._refreshAfter, MINUTE));
    }
  }

  private async _get(key: string, turn: Store["_turn"]): Promise<TEntry | undefined> {
    const entry = await this._during(turn, "readonly", (_state, entries) =>
      result<TEntry | undefined>(entries.get(key)),
    );
    return entry && this._isFresh(entry.fetchedAt) ? entry : undefined;
  }

  /** Not too old, and not from the future: then the clock was wrong, and nobody knows how old it is. */
  private _isFresh(fetchedAt: number): boolean {
    const age = Date.now() - fetchedAt;
    return age < this._maxAge && age > -5 * MINUTE;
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
      return this._counts(now) && now.turn === mine ? work(state, entries, now) : undefined;
    });
  }

  /** Deletes what is too old, and the oldest beyond the size. */
  private _cleanUp(entries: IDBObjectStore): Promise<void> {
    this._written = 0;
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
        if (sum + size > room || !this._isFresh(fetchedAt)) entries.delete(cursor.primaryKey);
        else sum += size;
        cursor.continue();
      };
    });
  }
}

const STATE = "state";
/** Stands for an endpoint in the key of a whole table. */
const WHOLE_TABLE = "*";
/** The same for the note that the table is too large to be kept whole. */
const TOO_LARGE = "!";

/** `rows` or `meta`, the table, the language, the endpoint. */
function keyOf(read: OfflineRead, endpoint = read.endpoint): string {
  const kind = endpoint === "meta" ? "meta" : "rows";
  return [kind, read.baseUrl + read.path, read.locale ?? "", endpoint].join("\n");
}

/** The keys of all that is kept for the table of `read`, as `meta` or as rows. */
function allLanguages(read: OfflineRead, endpoint = read.endpoint): IDBKeyRange {
  const table = keyOf({ ...read, locale: "" }, endpoint)
    .split("\n", 2)
    .join("\n");
  return IDBKeyRange.bound(`${table}\n`, `${table}\n\uffff`);
}

function stateOf(state: IDBObjectStore): Promise<TState | undefined> {
  return result<TState | undefined>(state.get(STATE));
}

/** In bytes, as they lie in the database. */
function sizeOf(key: string, text: string): number {
  return new Blob([key, text]).size;
}

/** Whether no answer came from the server. One that took too long counts, a cancelled read does not. */
function isUnanswered(error: unknown): boolean {
  if (error instanceof ClientError) return error.status >= 502 && error.status <= 504;
  return (
    error instanceof TransportError &&
    (error.cause as { name?: unknown } | undefined)?.name !== "AbortError"
  );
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

/**
 * Who is signed in, in `localStorage`: a change is there at once, for all tabs,
 * also when the page goes away or the database fails.
 */
class Session {
  constructor(private readonly _key: string) {}

  /** `null`: nobody, or it was deleted. `undefined`: there is no `localStorage`. */
  last(): TSession | null | undefined {
    try {
      // (on a server the look at `localStorage` alone can print a warning)
      if (typeof indexedDB === "undefined") return undefined;
      return JSON.parse(localStorage.getItem(this._key)!) as TSession | null;
    } catch {
      return undefined;
    }
  }

  set(session: TSession): void {
    try {
      localStorage.removeItem(this._key); // (that works also when it is full)
      localStorage.setItem(this._key, JSON.stringify(session));
    } catch {
      // full: as if nobody were signed in
    }
  }
}

/** How long the app waits for the database to open; without it, it goes on without the store. */
const OPEN_LIMIT = 3000;

/** The IndexedDB database with the two stores `state` and `entries`. */
class Database {
  private _open?: Promise<IDBDatabase | undefined>;

  constructor(private readonly _name: string) {}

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
      const opened = this._opened();
      const db = await opened;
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
        db.close();
        this._forget(opened);
      }
    }
    return undefined;
  }

  /** The next one opens the database again, if `opened` is still the current connection. */
  private _forget(opened: Database["_open"]): void {
    if (this._open === opened) this._open = undefined;
  }

  private _opened(): Promise<IDBDatabase | undefined> {
    if (this._open) return this._open;
    const opened = new Promise<IDBDatabase | undefined>((done) => {
      let late = false;
      const limit = setTimeout(() => {
        late = true;
        done(undefined);
      }, OPEN_LIMIT);
      const finish = (db?: IDBDatabase) => {
        clearTimeout(limit);
        done(db);
      };
      try {
        const request = indexedDB.open(this._name, 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore("state");
          const entries = request.result.createObjectStore("entries", { keyPath: "key" });
          entries.createIndex("age", ["fetchedAt", "size"]);
        };
        request.onsuccess = () => {
          const db = request.result;
          const close = () => {
            db.close();
            this._forget(opened);
          };
          db.onclose = close;
          db.onversionchange = close;
          if (late) close(); // the next one opens it again
          else finish(db);
        };
        request.onerror = () => {
          finish();
          this._forget(opened);
        };
      } catch {
        finish(); // no IndexedDB here
      }
    });
    this._open = opened;
    return opened;
  }
}
