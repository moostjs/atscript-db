import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// The recipe of docs/adapters/mongodb-closing-periods.md, its code read from the
// page: two closing runs, a removing run and a reader, stopped and resumed at
// every step, neither lose nor double a row.

const url = (path: string) => new URL(path, import.meta.url);
const page = readFileSync(url("../../../../../docs/adapters/mongodb-closing-periods.md"), "utf8");
const blocks = (lang: string) =>
  [...page.matchAll(new RegExp("```" + lang + "\\n(.*?)```", "gs"))].map((m) => m[1]);

type Tables = Record<"pages" | "days" | "closed", any>;
interface Recipe {
  closeDay(day: number): Promise<void>;
  removeLiveRows(day: number): Promise<void>;
  viewsBetween(from: number, to: number): Promise<number>;
}
// (its imports and tables are handed in)
const code = stripTypeScriptTypes(
  blocks("ts")
    .join("\n")
    .replace(/^import .*$|^const \w+ = db\.getTable\(.*$/gm, "")
    .replace(/^export /gm, ""),
);
// oxlint-disable-next-line typescript/no-implied-eval -- the code of our own docs page
const recipeOver = new Function(
  "{ pages, days, closed }",
  `${code}\nreturn { closeDay, removeLiveRows, viewsBetween };`,
) as (tables: Tables) => Recipe;

const DAY = 86_400_000;
const FIRST = Date.UTC(2026, 0, 1);
const VIEWS = [5, 7, 11, 13];
const TOTAL = VIEWS.reduce((a, b) => a + b, 0);

let server: { getUri(): string; stop(): Promise<unknown> };
let client: MongoClient;
let tables: Tables;
let recipes: Recipe;

beforeAll(async () => {
  await prepareFixtures();
  const fx = (await import("./fixtures/closing-days.as")) as any;
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  const space = new DbSpace(() => new MongoAdapter(client.db("closing_days"), client));
  tables = {
    pages: space.getTable(fx.PageCount),
    days: space.getTable(fx.PageCountDay),
    closed: space.getTable(fx.ClosedDay),
  };
  // (one mark per day: the unique index on its key comes with schema sync)
  await new SchemaSync(space).run([fx.PageCount, fx.PageCountDay, fx.ClosedDay]);
  recipes = recipeOver(tables);
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

/** A job that makes one call to a table per `step`; a delete is stopped halfway too. */
function stepper(start: (recipe: Recipe) => Promise<unknown>) {
  let release: (() => void) | undefined;
  let waiting: (() => void) | undefined;
  let over = false;
  const turn = () =>
    new Promise<void>((resolve) => {
      release = resolve;
      waiting?.();
    });
  const stepped = (table: any) =>
    new Proxy(table, {
      get:
        (_, name: string) =>
        async (...args: any[]) => {
          await turn();
          if (name === "deleteMany") {
            const [row] = await table.findMany({ filter: args[0], controls: { $limit: 1 } });
            if (row) await table.deleteMany({ ...args[0], page: row.page });
            await turn();
          }
          return table[name](...args);
        },
    });
  const { pages, days, closed } = tables;
  const job = start(
    recipeOver({ pages: stepped(pages), days: stepped(days), closed: stepped(closed) }),
  ).finally(() => {
    over = true;
    waiting?.();
  });
  // (looked at by whoever steps; a job left behind never settles)
  job.catch(() => {});
  /** Lets the job make its next call and run up to the one after it. */
  const step = async () => {
    if (!release && !over) await new Promise<void>((resolve) => (waiting = resolve));
    if (over) return false;
    const go = release!;
    const next = new Promise<void>((resolve) => (waiting = resolve));
    release = undefined;
    go();
    await next;
    return true;
  };
  return {
    job,
    step,
    async steps(n: number) {
      for (let i = 0; i < n && (await step()); i++);
    },
  };
}

let last = 0;
/** A day of its own for each case, with its live rows. */
async function newDay() {
  const day = FIRST + ++last * DAY;
  await tables.pages.insertMany(
    VIEWS.map((views, i) => ({ id: last * 10 + i, day, siteId: i % 2, page: `p${i}`, views })),
  );
  return day;
}
const views = (day: number) => recipes.viewsBetween(day, day + DAY);
const everyStep = (n: number) => Array.from({ length: n + 1 }, (_, i) => i);
const CLOSE_STEPS = 6;
const REMOVE_STEPS = 6;

/** Both jobs once more: the day is closed, its live rows are gone, nothing is left over. */
async function settles(day: number, where: string) {
  await recipes.closeDay(day);
  await recipes.removeLiveRows(day);
  expect(await tables.pages.count({ filter: { day }, controls: {} }), where).toBe(0);
  expect(await tables.days.count({ filter: { day }, controls: {} }), where).toBe(VIEWS.length);
  expect(await views(day), where).toBe(TOTAL);
}

describe("closing a day, as the docs do it", () => {
  it("the model of the page is the one tested", () => {
    const fixture = readFileSync(url("./fixtures/closing-days.as"), "utf8");
    expect(fixture).toContain(blocks("atscript")[0]!.replace("// src/counts.as\n", ""));
  });

  it("takes the steps the cases below count on", async () => {
    const day = await newDay();
    for (const [job, n] of [
      [stepper((r) => r.closeDay(day)), CLOSE_STEPS],
      [stepper((r) => r.removeLiveRows(day)), REMOVE_STEPS - 1],
    ] as const) {
      let steps = 0;
      while (await job.step()) steps++;
      expect(steps).toBe(n);
    }
    await settles(day, "alone");
  });

  it("two closing runs and a removing one, interleaved and stopped at every step", async () => {
    for (const i of everyStep(CLOSE_STEPS)) {
      for (const j of everyStep(CLOSE_STEPS)) {
        for (const k of everyStep(REMOVE_STEPS)) {
          for (const resumed of ["both", "the first", "the second"]) {
            const day = await newDay();
            const where = `${i}, ${j}, removal ${k}, ${resumed} resumed`;
            const a = stepper((r) => r.closeDay(day));
            const b = stepper((r) => r.closeDay(day));
            await a.steps(i);
            await b.steps(j);
            const remove = stepper((r) => r.removeLiveRows(day));
            await remove.steps(k);
            expect(await views(day), where).toBe(TOTAL);
            if (resumed !== "the second") await a.steps(Infinity);
            expect(await views(day), where).toBe(TOTAL);
            await recipes.removeLiveRows(day);
            expect(await views(day), where).toBe(TOTAL);
            if (resumed !== "the first") await b.steps(Infinity);
            await remove.steps(Infinity);
            expect(await views(day), where).toBe(TOTAL);
            await settles(day, where);
          }
        }
      }
    }
    // (half a minute alone, many times that on a busy machine)
  }, 600_000);

  it("a reader never sees too few or too many, whenever the day is closed and removed", async () => {
    // (more steps than a read has: it starts over when the day was closed)
    for (const at of everyStep(9)) {
      for (const k of everyStep(REMOVE_STEPS)) {
        for (const closes of ["before", "during"]) {
          const day = await newDay();
          if (closes === "before") await recipes.closeDay(day);
          let read: number | undefined;
          const reader = stepper(async (r) => (read = await r.viewsBetween(day, day + DAY)));
          await reader.steps(at);
          await recipes.closeDay(day);
          await stepper((r) => r.removeLiveRows(day)).steps(k);
          await reader.steps(Infinity);
          await reader.job;
          expect(read, `${at}, removal ${k}, closed ${closes}`).toBe(TOTAL);
        }
      }
    }
  });
});
