import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { build } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import dbPlugin from "@atscript/db/plugin";
import { describe, it, expect } from "vite-plus/test";

import MssqlPlugin from "../plugin/index";

/** The error messages of compiling a table whose `name` field carries `annotations`. */
async function errorsFor(annotations: string): Promise<string[]> {
  const rootDir = mkdtempSync(join(tmpdir(), "mssql-plugin-"));
  writeFileSync(
    join(rootDir, "fixture.as"),
    `
@db.table 'ms_t'
export interface MsT {
    @meta.id
    id: number

    ${annotations}
    name: string
}
`,
  );
  const repo = await build({
    rootDir,
    entries: ["fixture.as"],
    plugins: [tsPlugin(), dbPlugin(), MssqlPlugin()],
  });
  const diagnostics = await repo.diagnostics();
  return (
    [...diagnostics.values()]
      .flat()
      // TSeverity.Error (the enum is not exported)
      .filter((m) => (m.severity as number) === 1)
      .map((m) => m.message)
  );
}

describe("MssqlPlugin", () => {
  it("@db.mssql.type and @db.mssql.collate compile", async () => {
    expect(
      await errorsFor(
        '@db.mssql.type "NVARCHAR(100)"\n    @db.mssql.collate "Latin1_General_100_CS_AS_SC"',
      ),
    ).toEqual([]);
  });

  it.each(["Latin1 General", "x; DROP TABLE t", "Latin1_General-CI"])(
    "refuses the collation %j",
    async (name) => {
      expect(await errorsFor(`@db.mssql.collate "${name}"`)).toEqual([
        `@db.mssql.collate takes a collation name (letters, digits, _), got '${name}'`,
      ]);
    },
  );
});
