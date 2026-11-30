import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { syncSchema, type TSyncResult } from "@atscript/db/sync";

import { PostgresAdapter } from "../postgres-adapter";
import { PgDriver } from "../pg-driver";
import { prepareFixtures } from "./test-utils";
import { pgReachable, recreatePgDatabase, dropPgDatabase } from "./live-server";

// Server-gated: runs against a live PostgreSQL when one is reachable, skips
// otherwise (`ATSCRIPT_PG_TEST_URL` / `POSTGRES_TEST_URI`). PostgreSQL refuses
// a DROP TABLE (2BP01) or an ALTER COLUMN TYPE under a dependent view, and
// sync never CASCADEs: an unchanged managed view over a table whose step
// rebuilds it — or, retyped in place, a column the view reads — is dropped
// first and recreated after the tables (since 0.1.205). A view not reading
// the column retyped in place is left alone: PostgreSQL tracks a view's
// dependencies per column.

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const DB = "r21_view_cascade_pg";
const reachable = await pgReachable();

let fx: Record<string, any>;

describe.skipIf(!reachable)(
  "[pg live] an unchanged managed view over a table the run rebuilds or retypes",
  () => {
    let driver: PgDriver;

    beforeAll(async () => {
      await prepareFixtures();
      fx = await import("./fixtures/view-cascade.as");
      driver = new PgDriver(await recreatePgDatabase(DB));
    });

    afterAll(async () => {
      await driver?.close();
      await dropPgDatabase(DB);
    });

    const stage = (table: unknown): Promise<TSyncResult> =>
      syncSchema(
        new DbSpace(() => new PostgresAdapter(driver)),
        [table as never, fx.VcasNames, fx.VcasQtys],
        { onError: "silent" },
      );
    /** The run synced; `cascaded` recreated with the table (own definitions unchanged), the other view left alone. */
    const expectCascade = (result: TSyncResult, cascaded: string[]) => {
      expect(result.entries.flatMap((e) => e.errors)).toEqual([]);
      expect(result.status).toBe("synced");
      for (const view of ["vcas_names", "vcas_qtys"]) {
        expect(
          result.entries.find((e) => e.name === view),
          view,
        ).toMatchObject(
          cascaded.includes(view)
            ? {
                status: "alter",
                recreated: true,
                definitionChanged: false,
                cascadeFrom: ["vcas_items"],
              }
            : { status: "in-sync", recreated: false, cascadeFrom: [] },
        );
      }
    };
    const columnType = async (column: string) =>
      (
        await driver.get<{ t: string }>(
          `SELECT data_type || COALESCE('(' || character_maximum_length || ')', '') AS t
             FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'vcas_items' AND column_name = $1`,
          [column],
        )
      )?.t;
    const names = async () =>
      (await driver.all<{ name: string }>(`SELECT name FROM vcas_names ORDER BY id`)).map(
        (r) => r.name,
      );

    it("a column one view reads retyped in place (VARCHAR(20) → VARCHAR(40)): that view only", async () => {
      expect((await stage(fx.VcasItemV1)).status).toBe("synced");
      await driver.run(
        `INSERT INTO vcas_items (id, name, qty) VALUES (1, 'a', '5'), (2, 'b', '7')`,
      );
      const result = await stage(fx.VcasItemV2);
      expectCascade(result, ["vcas_names"]);
      expect(result.entries.find((e) => e.name === "vcas_items")!.typeChanges).toMatchObject([
        { column: "name" },
      ]);
      expect(await columnType("name")).toBe("character varying(40)");
      expect(await names()).toEqual(["a", "b"]);
    });

    it("a column retyped through a recreate (@db.sync.method 'recreate'): every view", async () => {
      const result = await stage(fx.VcasItemV3);
      expectCascade(result, ["vcas_names", "vcas_qtys"]);
      expect(result.entries.find((e) => e.name === "vcas_items")!.recreated).toBe(true);
      expect(await columnType("qty")).toBe("double precision");
      expect(await names()).toEqual(["a", "b"]);
    });

    it("a column retyped through a drop-and-recreate (@db.sync.method 'drop'): every view; a re-run is up to date", async () => {
      const result = await stage(fx.VcasItemV4);
      expectCascade(result, ["vcas_names", "vcas_qtys"]);
      expect(await columnType("qty")).toBe("text");
      expect(await names()).toEqual([]);
      expect((await stage(fx.VcasItemV4)).status).toBe("up-to-date");
    });
  },
);
