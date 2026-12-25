import { describe, it, expect, beforeAll } from "vite-plus/test";

import { bindTable, prepareFixtures } from "./test-utils";
import { catalogAnswer, ddlOf } from "./sync-catalog";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/pk-composite.as");
});

describe("rebuildPrimaryKey", () => {
  it("makes the entering columns NOT NULL, swaps the key, re-declares the leaving ones", async () => {
    const { driver, adapter } = bindTable(fx.PkcComposite, {
      answer: catalogAnswer({
        columns: {
          '"pkc_enrollments"': [
            { name: "id", type: "bigint", identity: true, pk: true },
            { name: "studentId", type: "float", nullable: true },
            { name: "courseId", type: "float" },
            { name: "grade", type: "nvarchar", len: -1, nullable: true },
          ],
        },
        indexes: {
          '"pkc_enrollments"': [
            { name: "PK_pkc_enrollments", columns: ["id"], pk: true },
            { name: "atscript__plain__by_student", columns: ["studentId"] },
          ],
        },
      }),
    });
    await adapter.rebuildPrimaryKey({ from: ["id"], to: ["studentId", "courseId"] });
    expect(driver.begun).toHaveLength(1);
    expect(ddlOf(driver.calls)).toEqual([
      // an indexed column changes its nullability only with the index lifted
      `DROP INDEX "atscript__plain__by_student" ON "pkc_enrollments"`,
      `ALTER TABLE "pkc_enrollments" ALTER COLUMN "studentId" FLOAT NOT NULL`,
      `ALTER TABLE "pkc_enrollments" DROP CONSTRAINT "PK_pkc_enrollments"`,
      `ALTER TABLE "pkc_enrollments" ADD CONSTRAINT "PK_pkc_enrollments" PRIMARY KEY ("studentId", "courseId")`,
    ]);
  });

  it("adds the key without dropping one that is already gone", async () => {
    const { driver, adapter } = bindTable(fx.PkcSingle, {
      answer: catalogAnswer({
        columns: {
          '"pkc_enrollments"': [
            { name: "id", type: "bigint", identity: true },
            { name: "studentId", type: "float" },
            { name: "courseId", type: "float" },
          ],
        },
      }),
    });
    await adapter.rebuildPrimaryKey({ from: ["studentId", "courseId"], to: ["id"] });
    expect(ddlOf(driver.calls)).toEqual([
      `ALTER TABLE "pkc_enrollments" ADD CONSTRAINT "PK_pkc_enrollments" PRIMARY KEY ("id")`,
    ]);
  });

  it("counts key violations and probes for rows, in the table or under another name", async () => {
    const { driver, adapter } = bindTable(fx.PkcComposite, {
      all: [
        [`AS "violations"`, [{ violations: 3 }]],
        [`AS "present"`, [{ present: 1 }]],
      ],
    });
    expect(await adapter.countKeyViolations(["studentId", "courseId"])).toBe(3);
    expect(await adapter.hasRows("old_name")).toBe(true);
    expect(driver.calls.map((c) => c.sql)).toEqual([
      `SELECT (SELECT COUNT(*) FROM "pkc_enrollments" WHERE "studentId" IS NULL OR "courseId" IS NULL) + ` +
        `(SELECT COALESCE(SUM("n"), 0) FROM (SELECT COUNT(*) AS "n" FROM "pkc_enrollments" WHERE "studentId" IS NOT NULL AND "courseId" IS NOT NULL ` +
        `GROUP BY "studentId", "courseId" HAVING COUNT(*) > 1) "d") AS "violations"`,
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM "old_name") THEN 1 ELSE 0 END AS "present"`,
    ]);
  });
});
