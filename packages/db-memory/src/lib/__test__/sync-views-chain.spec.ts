import { SchemaSync } from "@atscript/db/sync";
import { describe, it, expect, beforeAll } from "vite-plus/test";

import { createTestSpace, prepareFixtures } from "./test-utils";

// Views over views, join aliases and renamed columns on the memory adapter:
// memory has no native views (since 0.1.205) — it reads a projection view
// through its entry table and refuses every other view, in sync pre-flight
// and when the space hands it out, with one message. (Before, sync created
// them and every read returned no rows.)

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/view-chain.as");
});

const refusal = (view: string, problem: string) =>
  `View "${view}": MemoryAdapter has no native views, so the view is read through its entry table — that works for projection views only (no joins, aggregates, computed columns or renamed fields): ${problem}`;

describe("MemoryAdapter — views that need a view engine", () => {
  it("sync pre-flight refuses each with the read-through message, and creates nothing", async () => {
    const db = createTestSpace();
    const result = await new SchemaSync(db).run(
      [fx.VcParisPeople, fx.VcPeopleDepts, fx.VcStaff, fx.VcPeople, fx.VcDepartment, fx.VcEmployee],
      { force: true, onError: "silent" },
    );
    expect(result.status).toBe("refused");
    const errors = (name: string) => result.entries.find((e) => e.name === name)!.errors;
    expect(errors("vc_people")).toEqual([
      refusal("vc_people", `"name" is a renamed field — it reads "vc_employees.full_name"`),
    ]);
    expect(errors("vc_people_depts")).toEqual([
      refusal("vc_people_depts", `its entry "vc_people" is a view, not a table`),
    ]);
    expect(errors("vc_paris_people")).toEqual([
      refusal("vc_paris_people", `its entry "vc_people_depts" is a view, not a table`),
    ]);
    expect(errors("vc_staff")).toEqual([refusal("vc_staff", `it joins "VcManager"`)]);
    expect(await db.getAdapter(fx.VcEmployee).tableExists!()).toBe(false);
  });

  it("the space refuses them when first got, with the same message", () => {
    const db = createTestSpace();
    expect(() => db.getView(fx.VcStaff)).toThrow(refusal("vc_staff", `it joins "VcManager"`));
    expect(() => db.get(fx.VcCityCounts)).toThrow(
      refusal("vc_city_counts", `"people" is an aggregate (@db.agg.count)`),
    );
  });
});
