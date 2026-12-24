import type { TAnnotationsTree } from "@atscript/core";
import { AnnotationSpec } from "@atscript/core";

import { MSSQL_COLLATION_RE } from "../annotation-values";

/**
 * SQL Server-specific annotations.
 *
 * Merged into the global config under `{ db: { mssql: ... } }` so they
 * live alongside core's `@db.table`, `@db.index.*`, etc.
 *
 * These annotations opt in to SQL Server-specific behavior. Files using only
 * portable `@db.*` annotations remain adapter-agnostic.
 */
export const annotations: TAnnotationsTree = {
  type: new AnnotationSpec({
    description:
      "Overrides the native SQL Server column type.\n\n" +
      '```atscript\n@db.mssql.type "NVARCHAR(100)"\nname: string\n```',
    nodeType: ["prop"],
    passedWhenReferred: false,
    multiple: false,
    argument: {
      name: "type",
      type: "string",
      description:
        'Native SQL Server column type (e.g., "NVARCHAR(100)", "VARCHAR(MAX)", "MONEY").',
    },
  }),

  collate: new AnnotationSpec({
    description:
      "Specifies a native SQL Server collation (overrides portable `@db.column.collate`).\n\n" +
      '```atscript\n@db.mssql.collate "Latin1_General_100_CS_AS_SC"\nname: string\n```\n\n' +
      "Any collation the server provides is accepted; an unknown one fails the schema sync.",
    nodeType: ["prop"],
    passedWhenReferred: false,
    multiple: false,
    argument: {
      name: "collation",
      type: "string",
      description: 'Native SQL Server collation name (e.g., "Latin1_General_100_CS_AS_SC").',
    },
    validate(_token, args) {
      const arg = args[0];
      if (!arg || MSSQL_COLLATION_RE.test(arg.text)) return [];
      return [
        {
          message: `@db.mssql.collate takes a collation name (letters, digits, _), got '${arg.text}'`,
          severity: 1,
          range: arg.range,
        },
      ];
    },
  }),
};
