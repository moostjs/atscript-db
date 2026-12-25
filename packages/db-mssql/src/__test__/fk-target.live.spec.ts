import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { caught, expectInSync, expectSynced, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// Rule 22 on a live SQL Server (2025 by default; 2022 with
// ATSCRIPT_MSSQL_LANE=2022): a unique field that may be empty and that a
// foreign key points at has a plain unique index (one empty value), and the
// foreign key is SQL Server's own. The index turns filtered again when no
// foreign key points at the field (the live foreign key that uses it dropped
// first), and plain again once one does — refused with a clear message, the
// table as it was, while several rows leave the field empty. Each model
// version syncs in a space of its own: a space knows every table registered
// in it, and an earlier version's foreign key would still point at the field.

const DB = "atscript_r22_fk_target";
const INDEX = "atscript__unique__r22_code";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

const table = (type: unknown): any => space.getTable(type as any);

/** A fresh space over the driver, as a process with only `types` in its model has. */
function spaceOf(types: unknown[]): DbSpace {
  space = new DbSpace(() => new MssqlAdapter(driver));
  for (const type of types) void space.getTable(type as any);
  return space;
}

/** The filter of the code index (`null`: plain), `undefined` without the index. */
async function codeFilter(): Promise<string | null | undefined> {
  const row = await driver.get<{ f: string | null }>(
    `SELECT filter_definition AS "f" FROM sys.indexes WHERE object_id = OBJECT_ID(N'r22_a_targets') AND name = ?`,
    [INDEX],
  );
  return row ? row.f : undefined;
}

/** The names of the foreign keys of `r22_b_sources`. */
async function sourceFks(): Promise<string[]> {
  const rows = await driver.all<{ name: string }>(
    `SELECT name AS "name" FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID(N'r22_b_sources')`,
  );
  return rows.map((r) => r.name);
}

describe.skipIf(!reachable)(
  "[mssql live] rule 22: foreign keys to unique fields that may be empty",
  () => {
    beforeAll(async () => {
      await prepareFixtures();
      fx = await import("./fixtures/fk-target.as");
      ({ driver } = await openMssqlSpace(DB));
    });

    afterAll(async () => {
      await driver?.close();
      await dropMssqlDatabase(DB);
    });

    it("the field's index is plain: one empty value; the foreign key is enforced", async () => {
      const types = [fx.R22Target, fx.R22Source];
      expectSynced(await new SchemaSync(spaceOf(types)).run(types, { force: true }));
      await expectInSync(space, types);
      expect(await codeFilter()).toBeNull();
      expect(await sourceFks()).toEqual(["FK_r22_b_sources_targetCode"]);

      const targets = table(fx.R22Target);
      await targets.insertMany([{ id: 1, code: "a" }, { id: 2 }]);
      expect((await caught(targets.insertOne({ id: 3 }))).code).toBe("CONFLICT");
      const sources = table(fx.R22Source);
      await sources.insertMany([{ id: 1, targetCode: "a" }, { id: 2 }]);
      expect((await caught(sources.insertOne({ id: 3, targetCode: "zz" }))).code).toBe(
        "FK_VIOLATION",
      );
    });

    // WHY: the target syncs first (no foreign key orders them any more), and SQL Server neither
    // drops nor filters an index a foreign key uses (3723, 1907): its foreign key goes first.
    it("no foreign key points at it any more: filtered again, many empty values", async () => {
      const types = [fx.R22Target, fx.R22SourceFree];
      expectSynced(await new SchemaSync(spaceOf(types)).run(types, { force: true }));
      await expectInSync(space, types);
      expect(await codeFilter()).toBe("([code] IS NOT NULL)");
      expect(await sourceFks()).toEqual([]);
      await table(fx.R22Target).insertMany([{ id: 3 }, { id: 4 }]);
    });

    it("a foreign key again over several empty values: a clear error, the table as it was", async () => {
      const types = [fx.R22Target, fx.R22Source];
      const failed = await new SchemaSync(spaceOf(types)).run(types, { force: true });
      const target = failed.entries.find((e: any) => e.name === "r22_a_targets")!;
      expect(target.errors?.join("\n")).toContain(
        `Unique index "${INDEX}" of "r22_a_targets" allows only one empty value in "code", but several rows leave it empty`,
      );
      expect(await codeFilter()).toBe("([code] IS NOT NULL)");
      expect(await table(fx.R22Target).count({ filter: {} })).toBe(4);

      await driver.exec(`DELETE FROM "r22_a_targets" WHERE "id" IN (3, 4)`);
      expectSynced(await new SchemaSync(space).run(types, { force: true }));
      await expectInSync(space, types);
      expect(await codeFilter()).toBeNull();
      expect(await sourceFks()).toEqual(["FK_r22_b_sources_targetCode"]);
    });
  },
);
