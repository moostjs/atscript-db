import path from "path";

import { expect } from "vite-plus/test";
import { DbError, DbSpace } from "@atscript/db";
import type { TDbIsolationLevel } from "@atscript/db";
import { prepareFixtures as prepare } from "@atscript/typescript/test-utils";
import dbPlugin from "@atscript/db/plugin";
import { SchemaSync } from "@atscript/db/sync";

import { MssqlAdapter } from "../mssql-adapter";
import MssqlPlugin from "../plugin/index";
import type {
  TMssqlDriver,
  TMssqlExecutor,
  TMssqlRunResult,
  TMssqlServerInfo,
  TMssqlTransaction,
} from "../types";

/** Compiles `src/__test__/fixtures/*.as`. */
export async function prepareFixtures(): Promise<void> {
  const fixturesDir = path.join(path.dirname(import.meta.url.slice(7)), "fixtures");
  await prepare({ rootDir: fixturesDir, plugins: [dbPlugin(), MssqlPlugin()] });
}

// ── Mock driver ──────────────────────────────────────────────────────────────

export interface CapturedCall {
  /** Through the pool (`driver.*`) or inside a transaction. */
  via: "pool" | "tx";
  method: "run" | "all" | "get" | "exec";
  sql: string;
  params?: unknown[];
}

export interface TMockDriverOptions {
  /** Per-statement `run` answer (may throw a driver error); default `{ affectedRows: 1, rows: [] }`. */
  run?: (sql: string, params?: unknown[]) => Partial<TMssqlRunResult> | undefined;
  /** Canned `all` / `get` rows by SQL substring — first match wins. */
  all?: Array<[substring: string, rows: unknown[]]>;
  /** The error an `exec` statement fails with, if any. */
  execError?: (sql: string) => Error | undefined;
  /** Rows of an `all` / `get` by SQL and params, asked before {@link all}; `undefined` passes on. */
  answer?: (sql: string, params?: unknown[]) => unknown[] | undefined;
  /** Server facts of `serverInfo()`. */
  info?: Partial<TMssqlServerInfo>;
  /** `knownServerInfo()` answers `undefined` (no connection has read the facts yet). */
  unknownInfo?: boolean;
}

export type TMockDriver = TMssqlDriver & {
  calls: CapturedCall[];
  /** Begun transactions with their levels; committed / rolled back counts. */
  begun: Array<TDbIsolationLevel | undefined>;
  commits: () => number;
  rollbacks: () => number;
};

/** A {@link TMssqlDriver} recording every statement. */
export function createMockDriver(options: TMockDriverOptions = {}): TMockDriver {
  const calls: CapturedCall[] = [];
  const begun: Array<TDbIsolationLevel | undefined> = [];
  let commits = 0;
  let rollbacks = 0;
  const info: TMssqlServerInfo = {
    majorVersion: 17,
    engineEdition: 3,
    compatibilityLevel: 170,
    readCommittedSnapshot: true,
    xactAbort: false,
    ansiWarnings: true,
    arithAbort: true,
    ansiPadding: true,
    concatNullYieldsNull: true,
    fullTextInstalled: true,
    vectorType: true,
    ...options.info,
  };
  const pick = (sql: string, params?: unknown[]) =>
    options.answer?.(sql, params) ?? options.all?.find(([s]) => sql.includes(s))?.[1];

  const executor = (via: CapturedCall["via"]): TMssqlExecutor => ({
    async run(sql, params) {
      calls.push({ via, method: "run", sql, params });
      return { affectedRows: 1, rows: [], ...options.run?.(sql, params) };
    },
    async all<T>(sql: string, params?: unknown[]): Promise<T[]> {
      calls.push({ via, method: "all", sql, params });
      return (pick(sql, params) ?? []) as T[];
    },
    async get<T>(sql: string, params?: unknown[]): Promise<T | null> {
      calls.push({ via, method: "get", sql, params });
      return ((pick(sql, params) ?? [])[0] ?? null) as T | null;
    },
    async exec(sql) {
      calls.push({ via, method: "exec", sql });
      const error = options.execError?.(sql);
      if (error) throw error;
    },
  });

  return {
    calls,
    begun,
    commits: () => commits,
    rollbacks: () => rollbacks,
    ...executor("pool"),
    async begin(isolation?: TDbIsolationLevel): Promise<TMssqlTransaction> {
      begun.push(isolation);
      let ended = false;
      return {
        ...executor("tx"),
        isolation: isolation ?? "read committed",
        get ended() {
          return ended;
        },
        async commit() {
          ended = true;
          commits++;
        },
        async rollback() {
          if (ended) return;
          ended = true;
          rollbacks++;
        },
      };
    },
    async serverInfo(): Promise<TMssqlServerInfo> {
      return info;
    },
    knownServerInfo: () => (options.unknownInfo ? undefined : info),
    async close() {},
  };
}

/**
 * The table of `type` in a `DbSpace` of `MssqlAdapter`s over a mock driver
 * (`options`), its metadata built (the adapter hooks ran).
 */
export function bindTable(type: unknown, options?: TMockDriverOptions, logger?: unknown) {
  const driver = createMockDriver(options);
  const space = new DbSpace(
    () => new MssqlAdapter(driver),
    logger ? { logger: logger as any } : {},
  );
  const table = space.getTable(type as any);
  void table.fieldDescriptors;
  return { driver, space, table, adapter: table.getAdapter() as MssqlAdapter };
}

/** A driver error as node-mssql's normalised one carries it (`number`, `message`). */
export function serverError(number: number, message: string): Error {
  return Object.assign(new Error(message), { number });
}

/** The `DbError` `p` rejects with (fails the test when it resolves or throws something else). */
export async function caught(p: Promise<unknown>): Promise<DbError> {
  const error = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DbError);
  return error as DbError;
}

// ── Schema sync ──────────────────────────────────────────────────────────────

/** A schema-sync run that synced, no entry with an error. */
export function expectSynced(result: {
  status: string;
  entries: ReadonlyArray<{ errors?: readonly string[] }>;
}): void {
  expect(result.entries.flatMap((e) => e.errors ?? [])).toEqual([]);
  expect(result.status).toBe("synced");
}

/** A forced plan of `types` with nothing to do (an entry that has something prints). */
export async function expectInSync(space: DbSpace, types: unknown[]): Promise<void> {
  const plan = await new SchemaSync(space).plan(types as any[], { force: true });
  expect(plan.entries.filter((e) => e.status !== "in-sync").map((e) => e.print("plan"))).toEqual(
    [],
  );
}
