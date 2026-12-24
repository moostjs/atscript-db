import { AnnotationSpec, annotationExample } from "@atscript/core";
import type { TAnnotationsTree } from "@atscript/core";
import { isArray, isGroup, isInterface, isRef, isStructure, isPrimitive } from "@atscript/core";
import type {
  AtscriptDoc,
  SemanticNode,
  SemanticPrimitiveNode,
  SemanticRefNode,
  Token,
  TMessages,
} from "@atscript/core";
import {
  annotationTarget,
  checkedAsFieldOf,
  effectiveAnnotationNames,
  getDbTableOwner,
  getParentStruct,
  getParentTypeName,
  getTypeFields,
  isArrayType,
  isNestedField,
  isNullMember,
  isViewField,
  primitiveBaseType,
  searchFieldVerdict,
  validateFieldBaseType,
  validateIncompatible,
  walkFieldAncestors,
} from "../../shared/annotation-utils";
import { ENCRYPTED_INCOMPATIBLE, SEARCH_PROBLEM } from "../../shared/search-fields";
import { DERIVED_INCOMPATIBLE, JSON_LEAF_TYPES } from "../../shared/derived-rules";
import {
  CREATE_ONLY_KEY,
  SERVER_STAMPED_ON_UPDATE_KEYS,
  UPDATE_ONLY_KEY,
} from "../../shared/server-stamped";
import {
  encryptedTypeSearchProblem,
  isNavProp,
  jsonChainInfo,
  sealedSearchProblem,
} from "../../shared/view-validation";

/** The fields of a type — declared or inherited — that carry `@db.column.version`. */
function versionFields(node: SemanticNode | undefined, doc: AtscriptDoc): SemanticNode[] {
  const fields = getTypeFields(node, doc)?.values() ?? [];
  return [...fields].filter((prop) => prop.countAnnotations("db.column.version") > 0);
}

/**
 * At most one `@db.column.version` per table, for the version columns the
 * `@db.table` interface `owner` inherits: each column's own annotation counts
 * the fields of the type declaring it, so when none of them is checked as a
 * field of `owner` ({@link checkedAsFieldOf} — they all come from its bases),
 * two or more are reported on the table's `@db.table`.
 */
export function inheritedVersionProblems(
  owner: SemanticNode,
  doc: AtscriptDoc,
  range: Token["range"],
): TMessages {
  const fields = versionFields(owner, doc);
  if (
    fields.length <= 1 ||
    fields.some((prop) => checkedAsFieldOf(prop, "db.column.version", owner))
  ) {
    return [];
  }
  const names = fields.map((prop) => `"${prop.id ?? ""}"`).join(", ");
  return [
    {
      message: `At most one @db.column.version per table — inherited: ${names}`,
      severity: 1,
      range,
    },
  ];
}

/**
 * Compile-time placement rules of `@db.column.version.exempt` (E1–E5, W1, W2).
 * E6 (derived) lives in `DERIVED_INCOMPATIBLE`. The runtime mirror is
 * `TableMetadata._finalizeVersionExempt`.
 */
function validateVersionExempt(token: Token, doc: AtscriptDoc): TMessages {
  const errors = [] as TMessages;
  const field = annotationTarget(token, doc);
  if (!field) return errors;
  const fail = (message: string, severity: 1 | 2 = 1) => {
    errors.push({ message, severity, range: token.range });
  };
  const tag = "@db.column.version.exempt";

  if (field.countAnnotations("db.column.version") > 0) {
    fail(`${tag} cannot mark the version column itself`);
  }
  if (field.countAnnotations("meta.id") > 0) {
    fail(`${tag} cannot mark a primary key — it identifies the row and is never patched`);
  }
  if (isNavProp(field)) {
    fail(
      `${tag} cannot mark a navigation field — related rows follow their own table's versioning`,
    );
  }
  if (field.countAnnotations("db.ignore") > 0) {
    fail(`${tag} has no effect on an ignored field`, 2);
  }

  const { whole, owner: tableOwner } = walkFieldAncestors(field, ["db.json"]);
  if (whole) {
    fail(
      whole.via === "element"
        ? `${tag} cannot sit inside an array — mark the array field '${whole.id}' itself; array elements are not separate columns`
        : `${tag} cannot sit inside a @db.json field — mark the @db.json field '${whole.id}' itself; a JSON column is written as one value`,
    );
  }

  // W1: the enclosing top-level table has no version column (declared or inherited)
  if (tableOwner && tableOwner.countAnnotations("db.table") > 0) {
    const versions = versionFields(tableOwner, doc);
    if (versions.length === 0) {
      fail(
        `${tag} has no effect — table '${tableOwner.id ?? ""}' declares no @db.column.version`,
        2,
      );
    } else if (versions.some((prop) => prop.countAnnotations("db.column.version.token") > 0)) {
      // a token moves on every write the store accepts
      fail(
        `${tag} cannot sit on a table whose version is a @db.column.version.token — a token is issued by the store`,
      );
    }
  }
  return errors;
}

/** Annotations a `@db.column.version.token` field cannot carry, with the reason. */
const VERSION_TOKEN_INCOMPATIBLE: ReadonlyArray<[annotation: string, why: string]> = [
  ["db.default", "a token is issued by the store"],
  ["db.default.increment", "a token is issued by the store"],
  ["db.default.uuid", "a token is issued by the store"],
  ["db.default.now", "a token is issued by the store"],
  ["db.default.store", "a token is issued by the store"],
];

/** Annotations a `@db.default.store` field cannot carry, with the reason. */
const DEFAULT_STORE_INCOMPATIBLE: ReadonlyArray<[annotation: string, why: string]> = [
  ["db.default", "a field has one default"],
  ["db.default.increment", "a field has one default"],
  ["db.default.uuid", "a field has one default"],
  ["db.default.now", "a field has one default"],
  [
    "db.column.version",
    "a version the store issues is a @db.column.version.token, which the store fills",
  ],
  ["db.onUpdate.inc", "a change counter starts at 0"],
  ["db.column.derived", "a derived column is computed from its row"],
  ["db.json", "the store fills a scalar column, not a JSON value"],
];

/** Whether a field's type (refs unwound, `| null` members skipped) is an object or an array. */
function isObjectOrArray(def: SemanticNode | undefined, doc: AtscriptDoc): boolean {
  if (def && isRef(def)) return isObjectOrArray(doc.unwindRef(def)?.def, doc);
  if (isStructure(def) || isInterface(def) || isArray(def)) return true;
  return (
    !!def &&
    isGroup(def) &&
    (def.op === "|" || def.op === "&") &&
    def.unwrap().some((member) => !isNullMember(member) && isObjectOrArray(member, doc))
  );
}

/**
 * Compile-time rule of `@db.default.store`: a scalar field
 * outside any `@db.json` value or array element, with no other default and
 * not a version, change counter or derived column. `@db.encrypted` is in
 * `ENCRYPTED_INCOMPATIBLE`. The adapter capability is checked at table build.
 */
function validateDefaultStore(token: Token, doc: AtscriptDoc): TMessages {
  const tag = "@db.default.store";
  const errors = validateIncompatible(token, tag, DEFAULT_STORE_INCOMPATIBLE, doc);
  const field = annotationTarget(token, doc);
  if (!field) return errors;
  const fail = (message: string) => {
    errors.push({ message, severity: 1, range: token.range });
  };
  if (isObjectOrArray(field.getDefinition(), doc)) {
    fail(`${tag} requires a scalar field — the store fills a column`);
  }
  const { whole } = walkFieldAncestors(field, ["db.json"]);
  if (whole) {
    const where = whole.via === "element" ? "an array element" : "a @db.json value";
    fail(`${tag} cannot sit inside ${where} ('${whole.id}') — the store fills a column`);
  }
  return errors;
}

/**
 * Compile-time rules of `@db.column.version.token`: on the
 * `@db.column.version` field, a string, no `@db.default*`. A
 * `@db.column.version.exempt` on the table is reported on the exempt field
 * ({@link validateVersionExempt}). The runtime mirror is in `TableMetadata`.
 */
function validateVersionToken(token: Token, doc: AtscriptDoc): TMessages {
  const tag = "@db.column.version.token";
  const errors = validateFieldBaseType(token, doc, tag, "string");
  const field = annotationTarget(token, doc);
  if (!field) return errors;
  if (!effectiveAnnotationNames(field, doc).has("db.column.version")) {
    errors.push({
      message: `${tag} requires @db.column.version on the same field`,
      severity: 1,
      range: token.range,
    });
  }
  errors.push(...validateIncompatible(token, tag, VERSION_TOKEN_INCOMPATIBLE, doc));
  return errors;
}

/**
 * Build errors of `@db.patch.strategy "merge"` written where it never applies:
 * on a `@db.json` / `@db.encrypted` field, or inside an array element or such
 * a field. Author feedback only — at runtime it is inert there, as everywhere
 * `mergeStrategyPaths` skips.
 */
function validateMergePlacement(token: Token, doc: AtscriptDoc): TMessages {
  const tag = '@db.patch.strategy "merge"';
  const errors = validateIncompatible(
    token,
    tag,
    [
      ["db.json", "a JSON column is written as one value"],
      ["db.encrypted", "an encrypted field is written as one value"],
    ],
    doc,
  );
  const field = annotationTarget(token, doc);
  if (errors.length > 0 || !field) return errors;
  const { whole } = walkFieldAncestors(field, ["db.json", "db.encrypted"]);
  if (whole) {
    const where = whole.via === "element" ? "an array element" : `a @${whole.via} field`;
    errors.push({
      message: `${tag} cannot sit inside ${where} ('${whole.id}') — it is written as one value, so the merge strategy never applies there`,
      severity: 1,
      range: token.range,
    });
  }
  return errors;
}

/**
 * The definition behind a field type, refs unwound and a `T | null` of an
 * object `T` read as its `T` (a nullable object is an object, as at runtime —
 * `storedObjectType`). A `T[] | null` stays a union: array operators are
 * refused on it, so no patch strategy applies there.
 */
function nullableBase(def: SemanticNode | undefined, doc: AtscriptDoc): SemanticNode | undefined {
  if (def && isRef(def)) return nullableBase(doc.unwindRef(def)?.def, doc);
  if (!def || !isGroup(def) || def.op !== "|") return def;
  const values = def.unwrap().filter((member) => !isNullMember(member));
  const base = values.length === 1 ? nullableBase(values[0], doc) : undefined;
  return isStructure(base) || isInterface(base) ? base : def;
}

/** Annotations a `@db.onUpdate.inc` field cannot carry, with the reason. */
const ON_UPDATE_INC_INCOMPATIBLE: ReadonlyArray<[annotation: string, why: string]> = [
  ["meta.id", "the primary key identifies the row and is never updated"],
  ["db.column.version", "the version column is already bumped on every update"],
  ["db.onUpdate.now", "a field is either a time stamp or a counter"],
  ["db.default", "the counter starts at 0"],
  ["db.default.increment", "the counter starts at 0"],
  ["db.default.uuid", "the counter starts at 0"],
  ["db.default.now", "the counter starts at 0"],
  ["db.json", "a JSON column is written as one value"],
];

/**
 * Compile-time rules of `@db.onUpdate.inc`. The runtime
 * mirror (top level, encryption) is in `TableMetadata`.
 */
function validateOnUpdateInc(token: Token, doc: AtscriptDoc): TMessages {
  const tag = "@db.onUpdate.inc";
  const errors = validateFieldBaseType(token, doc, tag, "number");
  const fail = (message: string) => {
    errors.push({ message, severity: 1, range: token.range });
  };
  if (isNestedField(token, doc)) {
    fail(`${tag} must sit on a top-level field of the table, not inside a nested object`);
  }
  const field = annotationTarget(token, doc);
  if (!field) return errors;
  if (errors.length === 0 && !isIntegerField(field, doc)) {
    fail(`${tag} requires an integer field — use number.int (or @expect.int)`);
  }
  if (field.has("optional")) {
    fail(`${tag} requires a non-optional field — the counter is always populated (default 0)`);
  }
  errors.push(...validateIncompatible(token, tag, ON_UPDATE_INC_INCOMPATIBLE, doc));
  return errors;
}

/**
 * Compile-time rules of `@db.writable.create` / `.update`: a
 * top-level field of an interface — not a navigation or view field, not the
 * primary key or the version column, not both flags; not a field the caller
 * never writes after all (a `number.timestamp.created`, a `@db.onUpdate.inc`
 * counter) and a create-only field is not stamped on every update.
 * `@db.column.derived` is in `DERIVED_INCOMPATIBLE`. The runtime mirror (top
 * level) is in `TableMetadata`.
 */
function validateWritable(token: Token, doc: AtscriptDoc, key: string): TMessages {
  const tag = `@${key}`;
  const other = key === CREATE_ONLY_KEY ? UPDATE_ONLY_KEY : CREATE_ONLY_KEY;
  const stamps: Array<[string, string]> =
    key === CREATE_ONLY_KEY
      ? [...SERVER_STAMPED_ON_UPDATE_KEYS].map((stamp) => [
          stamp,
          "the field is written on every update",
        ])
      : [["db.onUpdate.inc", "the server writes the counter, never the caller — use neither"]];
  const errors = validateIncompatible(
    token,
    tag,
    [
      [other, "together they leave the field no write that sets it — use neither"],
      ["meta.id", "the primary key identifies the row; its write lifecycle is fixed"],
      ["db.column.version", "the version column is adapter-managed"],
      ...stamps,
    ],
    doc,
  );
  const fail = (message: string) => {
    errors.push({ message, severity: 1, range: token.range });
  };
  if (isNestedField(token, doc)) {
    fail(`${tag} must sit on a top-level field of the table, not inside a nested object`);
  }
  const field = annotationTarget(token, doc);
  if (!field) return errors;
  if (isNavProp(field)) {
    fail(`${tag} cannot mark a navigation field — related rows follow their own table's fields`);
  } else if (isViewField(field)) {
    fail(`${tag} cannot mark a view's own field — it is never written; mark the table's field`);
  } else if (isCreatedTimestamp(field, doc)) {
    fail(
      `${tag} cannot mark a number.timestamp.created field — the server stamps it on create and no update changes it; use neither`,
    );
  } else if (key === UPDATE_ONLY_KEY && errors.length === 0 && neverFilled(token, field, doc)) {
    const id = field.id ?? "field";
    errors.push({
      message: `Field "${id}" is empty until an update sets it: an insert never writes a ${tag} field, and a SQL column that must hold a value refuses it. Make it optional (${id}?: …) or give it a @db.default`,
      severity: 2,
      range: token.range,
    });
  }
  return errors;
}

/** What fills a column the insert leaves out. */
const FILLED_ON_INSERT: ReadonlyArray<[annotation: string, why: string]> = [
  "db.default",
  "db.default.increment",
  "db.default.uuid",
  "db.default.now",
  "db.default.store",
  "db.onUpdate.now",
  "db.column.derived",
].map((name) => [name, ""]);

/** Whether a field takes no `null` and nothing fills it when an insert leaves it out. */
function neverFilled(token: Token, field: SemanticNode, doc: AtscriptDoc): boolean {
  if (field.has("optional")) return false;
  const def = field.getDefinition();
  const type = def && isRef(def) ? doc.unwindRef(def)?.def : def;
  if (!type) return false;
  if (isGroup(type) && type.op === "|" && type.unwrap().some(isNullMember)) return false;
  return validateIncompatible(token, "", FILLED_ON_INSERT, doc).length === 0;
}

/** Whether a field is a `number.timestamp.created` (the runtime's `insertOnly` stamp). */
function isCreatedTimestamp(field: SemanticNode, doc: AtscriptDoc): boolean {
  const def = field.getDefinition();
  if (!def || !isRef(def)) return false;
  const leaf = doc.unwindRef(def)?.def;
  return isPrimitive(leaf) && leaf.tags.has("created");
}

/** The `@db.writable.create` / `.update` spec (`key`): no argument, one per field. */
function writableSpec(key: string, description: string): AnnotationSpec {
  return new AnnotationSpec({
    description,
    nodeType: ["prop"],
    passedWhenReferred: false,
    multiple: false,
    validate(token, _args, doc) {
      return validateWritable(token, doc, key);
    },
  });
}

/** Whether a numeric field is an integer: `number.int`, an `integer` base or `@expect.int`. */
function isIntegerField(field: SemanticNode, doc: AtscriptDoc): boolean {
  const def = field.getDefinition();
  if (!def || !isRef(def)) return true;
  const leaf = doc.unwindRef(def)?.def;
  if (primitiveBaseType(leaf) !== "number") return true;
  if ((leaf as SemanticPrimitiveNode).tags?.has("int")) return true;
  // `@expect.int` on the field or on an alias it refers to
  return effectiveAnnotationNames(field, doc).has("expect.int");
}

export const dbColumnAnnotations: TAnnotationsTree = {
  patch: {
    strategy: new AnnotationSpec({
      description: annotationExample(
        "Defines the **patching strategy** of a nested object or array field in patches " +
          "(`updateOne`, `bulkUpdate`, `updateMany`, HTTP `PATCH`).\n\n" +
          '- **"replace"** (default) → the object is **replaced**: required children must be sent, ' +
          "omitted optional ones are cleared. On a keyed array, a `$update` / `$upsert` item replaces " +
          "the matched element.\n" +
          '- **"merge"** → only the children the patch sends change; the others keep their stored ' +
          "values. On a keyed array, a `$update` / `$upsert` item merges into the matched element. " +
          "One level only: a nested object follows its own annotation.\n\n" +
          '**"merge" applies only where a patch reaches the object by its own path** (an object ' +
          "`T | null` field is a `T`). Inside an " +
          "array or tuple element, a union member or a `@db.json` / `@db.encrypted` field it never " +
          "applies: the object is validated in full and written as part of the whole value.",
        '@db.patch.strategy "merge"',
        "settings: {",
        "  notifications: boolean",
        "  preferences: {",
        "    theme: string",
        "  }",
        "}",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      multiple: false,
      argument: {
        name: "strategy",
        type: "string",
        description: 'The **patch strategy** for this field: `"replace"` (default) or `"merge"`.',
        values: ["replace", "merge"],
      },
      validate(token, args, doc) {
        const field = annotationTarget(token, doc);
        const errors = [] as TMessages;
        const definition = field?.getDefinition();
        if (!definition) {
          return errors;
        }
        const def = nullableBase(definition, doc);
        if (!isStructure(def) && !isInterface(def) && !isArray(def)) {
          errors.push({
            message: `@db.patch.strategy requires a field of type object or array`,
            severity: 1,
            range: token.range,
          });
        }
        if (args[0]?.text === "merge") {
          errors.push(...validateMergePlacement(token, doc));
        }
        return errors;
      },
    }),
  },

  column: {
    $self: new AnnotationSpec({
      description: annotationExample(
        "Overrides the physical column name in the database. " +
          "For nested (flattened) fields, the parent prefix is still prepended automatically. " +
          "Document storage (MongoDB) renames top-level fields only — a nested field keeps its name there.",
        '@db.column "first_name"',
        "firstName: string",
        "// → physical column: first_name",
        "",
        "// Nested:",
        "address: {",
        '  @db.column "zip_code"',
        "  zip: string",
        "}",
        "// → physical column: address__zip_code",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      argument: {
        name: "name",
        type: "string",
        description: "The column/field name (without parent prefix for nested fields).",
      },
    }),

    renamed: new AnnotationSpec({
      description: annotationExample(
        "Specifies the previous local field name for column rename migration. " +
          "The sync engine generates ALTER TABLE RENAME COLUMN instead of drop+add " +
          "(on document storage, top-level fields only).",
        '@db.column.renamed "zip"',
        "postalCode: string",
        "// Renames address__zip → address__postalCode",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      argument: {
        name: "oldName",
        type: "string",
        description: "The old local field name (parent prefix is reconstructed automatically).",
      },
    }),

    collate: new AnnotationSpec({
      description: annotationExample(
        "Portable collation for string comparison and sorting. " +
          "Adapters map the generic value to their native collation." +
          "\n\n" +
          '- **"binary"** — exact byte comparison (case-sensitive)\n' +
          '- **"nocase"** — case-insensitive comparison\n' +
          '- **"unicode"** — full Unicode-aware sorting\n\n' +
          "For adapter-specific collations, use `@db.<engine>.collate` instead.",
        '@db.column.collate "nocase"',
        "username: string",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      argument: {
        name: "collation",
        type: "string",
        values: ["binary", "nocase", "unicode"],
        description: 'Portable collation mode: "binary", "nocase", or "unicode".',
      },
      validate(token, args, doc) {
        return validateFieldBaseType(token, doc, "@db.column.collate", "string");
      },
    }),

    precision: new AnnotationSpec({
      description: annotationExample(
        "Sets decimal precision and scale for database storage. " +
          "Adapters map this to their native decimal type (e.g., `DECIMAL(10,2)` in SQL, ignored in MongoDB)." +
          "\n\n" +
          "For `decimal` fields the runtime value is a string; for `number` fields this is a DB storage hint only.",
        "@db.column.precision 10, 2",
        "price: decimal",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      argument: [
        {
          name: "precision",
          type: "number",
          description: "Total number of significant digits.",
        },
        {
          name: "scale",
          type: "number",
          description: "Number of digits after the decimal point.",
        },
      ],
      validate(token, args, doc) {
        return validateFieldBaseType(token, doc, "@db.column.precision", ["number", "decimal"]);
      },
    }),

    derived: new AnnotationSpec({
      description: annotationExample(
        "Declares a **derived column**: a read-only column computed from one `string`, " +
          "`number` or `boolean` leaf inside a `@db.json` field of the **same table**, so the " +
          "leaf can be filtered, sorted, grouped and indexed like a real column. The field's " +
          "type is a chain reference into that field (`customerId: Order.payload.customer.id`); " +
          "the path may not cross an array or a `@db.encrypted` field. Declare the field " +
          "optional when the path can be absent (a missing leaf reads as `null`). A value " +
          "written to it is dropped; `$inc` / `$dec` / `$mul` on it are rejected.\n\n" +
          "Storage per adapter, schema sync and the compatible annotations: " +
          "https://db.atscript.dev/api/storage#derived-columns",
        "@db.table 'orders'",
        "export interface Order {",
        "  @meta.id",
        "  id: number",
        "",
        "  @db.json",
        "  payload: {",
        "    customer: { id: string, vip: boolean }",
        "    total: number",
        "  }",
        "",
        "  @db.column.derived",
        "  @db.index.plain",
        "  customerId: Order.payload.customer.id",
        "",
        "  @db.column.derived",
        "  vip?: Order.payload.customer.vip",
        "}",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      multiple: false,
      validate(token, _args, doc) {
        const errors = [] as TMessages;
        const fail = (message: string, severity: 1 | 2 = 1) => {
          errors.push({ message, severity, range: token.range });
        };

        // D1: a top-level field of a @db.table — not a nested one, an annotate
        // block's chained entry or an entry of a block on a type that is no
        // interface included
        const field = annotationTarget(token, doc);
        const owner = getDbTableOwner(token, doc);
        if (isNestedField(token, doc) || (field && owner?.countAnnotations("db.table") === 0)) {
          fail("@db.column.derived is only valid on a top-level field of a @db.table interface");
          return errors;
        }
        if (!field) return errors;

        // D8: exclusive with every annotation that needs a stored / writable column
        errors.push(
          ...validateIncompatible(token, "@db.column.derived", DERIVED_INCOMPATIBLE, doc),
        );

        // D2/D3: the type is a chain reference into the enclosing table
        const definition = field.getDefinition();
        if (!definition || !isRef(definition) || !(definition as SemanticRefNode).hasChain) {
          fail(
            "@db.column.derived requires a chain reference into a @db.json field of the same table (e.g. `customerId: Order.payload.customer.id`)",
          );
          return errors;
        }
        const ref = definition as SemanticRefNode;
        const tableName = getParentTypeName(token, doc);
        if (ref.id !== tableName) {
          fail(
            `@db.column.derived must reference the enclosing table '${tableName ?? ""}', not '${ref.id ?? ""}' — a derived column reads its own row`,
          );
          return errors;
        }

        const info = jsonChainInfo(ref, doc.refOrigin(ref));
        const path = `${info.typeName}.${info.chain.join(".")}`;
        const notInsideJson = `@db.column.derived path '${path}' does not read inside a @db.json field — a flattened or scalar column needs no derived column`;
        if (info.chain.length < 2) {
          fail(notInsideJson);
          return errors;
        }
        if (!info.resolved) return errors;
        // D5: no arrays anywhere on the path
        if (info.viaArray) {
          fail(
            `@db.column.derived path '${path}' crosses an array — a derived column reads one scalar leaf`,
          );
          return errors;
        }
        // D4: the path descends into a @db.json field (no array — D5 above —
        // so the JSON root is a @db.json prop, and it is a step ABOVE the leaf)
        if (info.jsonRoot === undefined || info.jsonRoot >= info.chain.length) {
          fail(notInsideJson);
          return errors;
        }
        // D7: not inside an encrypted field
        if (info.viaEncrypted) {
          fail(
            `@db.column.derived path '${path}' reads inside a @db.encrypted field — ciphertext cannot be extracted`,
          );
          return errors;
        }
        // D6: string | number | boolean leaf
        if (info.leafType === undefined || !JSON_LEAF_TYPES.has(info.leafType)) {
          fail(
            `@db.column.derived path '${path}' must end at a string, number or boolean leaf` +
              (info.leafType ? ` (got '${info.leafType}')` : ""),
          );
          return errors;
        }
        // D9: an optional path may be absent → the field should be optional (warning)
        if (info.optional && !field.has("optional")) {
          fail(
            `@db.column.derived path '${path}' may be absent — declare the field optional (\`${field.id ?? ""}?:\`) so a missing leaf reads as null`,
            2,
          );
        }
        return errors;
      },
    }),

    dimension: new AnnotationSpec({
      description:
        "Marks a field as a dimension — groupable in aggregate queries ($groupBy). " +
        "Dimension fields automatically receive a database index during schema sync.",
      nodeType: ["prop"],
      passedWhenReferred: false,
    }),

    measure: new AnnotationSpec({
      description:
        "Marks a field as a measure — aggregatable in aggregate queries " +
        "(sum, avg, count, min, max). Only valid on number, decimal or long fields.",
      nodeType: ["prop"],
      passedWhenReferred: false,
      validate(token, _args, doc) {
        return validateFieldBaseType(token, doc, "@db.column.measure", [
          "number",
          "decimal",
          "long",
        ]);
      },
    }),

    filterable: columnCapability("filterable", "filtering"),

    sortable: columnCapability("sortable", "sorting"),

    searchable: new AnnotationSpec({
      description: annotationExample(
        "Includes this column in the generic `$search` fallback: when the adapter reports no " +
          "native search capability (no FTS / Atlas index configured), the readable controller " +
          "matches the `$search` term across all `@db.column.searchable` fields (`$or`). Where " +
          "adapter-native search IS available it wins and this annotation is not consulted. " +
          "String and integer columns only; floats, decimals and timestamps are refused.\n\n" +
          "- A **string** column matches when the term is a case-insensitive substring of its " +
          "text. The term is escaped literally — no user-supplied regex.\n" +
          "- An **integer** column (`number.int` and its sizes, `@expect.int`, " +
          "`@db.default.increment`) matches when the term is a substring of the number's decimal " +
          "text (`2946` finds `29461277`).\n" +
          '- **`"prefix"`** (integer columns only): the column matches when its decimal text ' +
          "STARTS with the term, which must be digits only (`180` finds `18000`–`18099`, not " +
          "`21800`). It filters by value ranges, which an index on the column serves, cut to " +
          "the field's `@expect.min` / `@expect.max` — a fixed-width code (`@expect.min 10000`, " +
          "`@expect.max 39999`) is one range. Negative " +
          "values never match, and a term with any other character matches nothing on this " +
          'column. On an integer member of a `@db.index.fulltext` index, `"prefix"` makes ' +
          "native search match the same prefix ranges instead of the exact number. Refused on " +
          "an array field and on a field inside an array.",
        '@db.table "jobs"',
        "export interface Job {",
        "  @db.column.searchable",
        "  jobName: string",
        "  @db.column.searchable",
        "  refNo: number.int",
        '  @db.column.searchable "prefix"',
        "  @expect.min 10000",
        "  @expect.max 39999",
        "  code: number.int",
        "}",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      multiple: false,
      argument: {
        optional: true,
        name: "match",
        type: "string",
        values: ["prefix"],
        description:
          '`"prefix"` — an integer column matches when its decimal text starts with the ' +
          "digits-only term (value ranges), instead of a substring of it (fallback) or the exact " +
          "number (`@db.index.fulltext` member).",
      },
      validate(token, args, doc) {
        const sealed = sealedSearchProblem(token, doc, "@db.column.searchable");
        if (sealed) return [sealed];
        const field = annotationTarget(token, doc);
        if (!field) return [];
        const verdict = searchFieldVerdict(field, doc);
        if ("problem" in verdict) {
          return [
            {
              message: `@db.column.searchable needs a string or an integer field — "${field.id}" ${verdict.problem}`,
              severity: 1,
              range: token.range,
            },
          ];
        }
        if (args[0]?.text !== "prefix") return [];
        const problem =
          isArrayType(field.getDefinition(), doc) || walkFieldAncestors(field, []).whole
            ? SEARCH_PROBLEM.prefixArray
            : verdict.kind === "integer"
              ? undefined
              : SEARCH_PROBLEM.prefix;
        if (!problem) return [];
        return [
          {
            message: `@db.column.searchable 'prefix' on "${field.id}" ${problem}`,
            severity: 1,
            range: args[0].range,
          },
        ];
      },
    }),

    version: {
      $self: new AnnotationSpec({
        description: annotationExample(
          "Marks a numeric column as the row's version for optimistic concurrency control (OCC). " +
            "The adapter auto-increments this column on every UPDATE, and callers may pass " +
            "`$cas: { <col>: N }` in a write payload to make the update conditional on the current version. " +
            "Direct writes to the version column (as plain SET, `$inc`, or `$mul`) are rejected. " +
            "Fields marked `@db.column.version.exempt` do not bump it.\n\n" +
            "A string field with `@db.column.version.token` instead holds an opaque version the store " +
            "issues (for example an HTTP entity tag), on adapters that support version tokens." +
            "\n\n**Constraints:**\n" +
            "- At most one version column per table.\n" +
            "- Must resolve to an integer type (`int`, `int32`, `int64`, etc.), or to a string " +
            "with `@db.column.version.token`.\n" +
            "- Default value on insert is `0` (an integer version).",
          "@db.column.version",
          "version: int",
        ),
        nodeType: ["prop"],
        passedWhenReferred: false,
        validate(token, _args, doc) {
          const field = annotationTarget(token, doc);
          const def = field?.getDefinition();
          const base = def && isRef(def) ? primitiveBaseType(doc.unwindRef(def)?.def) : undefined;
          const errors =
            base === "string"
              ? ([] as TMessages)
              : validateFieldBaseType(token, doc, "@db.column.version", "number");
          // A string version is the store's: only with the token modifier
          if (
            base === "string" &&
            field &&
            !effectiveAnnotationNames(field, doc).has("db.column.version.token")
          ) {
            errors.push({
              message:
                "@db.column.version on a string field: a string version is issued by the store — add @db.column.version.token",
              severity: 1,
              range: token.range,
            });
          }

          // Reject optional version fields — the column is server-managed and
          // always populated (DEFAULT 0); a nullable version column would let
          // `NULL + 1` produce `NULL` and silently break the auto-bump invariant.
          if (!field) return errors;
          if (field.has("optional")) {
            errors.push({
              message:
                "@db.column.version requires a non-optional field — version columns are always populated (default 0)",
              severity: 1,
              range: token.range,
            });
          }

          // Cross-field uniqueness: at most one @db.column.version per struct,
          // inherited fields included
          if (versionFields(getParentStruct(token, doc), doc).length > 1) {
            errors.push({
              message: "At most one @db.column.version per table",
              severity: 1,
              range: token.range,
            });
          }
          return errors;
        },
      }),

      exempt: new AnnotationSpec({
        description: annotationExample(
          "Marks a field as **version-exempt**: a patch that writes ONLY exempt fields " +
            "(`updateOne` / `bulkUpdate` without `$cas`, `updateMany`) leaves `@db.column.version` unchanged " +
            "and adds no version check. A patch touching any other field bumps as usual; `$cas`, replace and " +
            "`touchMany` always bump. Use it for derived/reporting columns refreshed in the background " +
            "(scores, counters, caches) so they do not invalidate versions held by editors. " +
            "On an object field it covers every nested field.",
          "@db.column.version",
          "version: number.int",
          "@db.column.version.exempt",
          "score: number",
        ),
        nodeType: ["prop"],
        passedWhenReferred: false,
        multiple: false,
        validate(token, _args, doc) {
          return validateVersionExempt(token, doc);
        },
      }),

      token: new AnnotationSpec({
        description: annotationExample(
          "Makes the `@db.column.version` field a **version token**: an opaque string the store " +
            "issues and moves on every successful write (for example an HTTP entity tag), instead " +
            "of a counter the adapter increments. `$cas: { <col>: '<token>' }` makes a write " +
            "conditional on it; a stale token matches nothing (`matchedCount: 0`). Valid only on a " +
            "table whose adapter supports version tokens (`supportsVersionTokens()`); the bundled " +
            "adapters do not." +
            "\n\n**Constraints:** on the `@db.column.version` field, a non-optional string; no " +
            "`@db.default*` on it and no `@db.column.version.exempt` on the table. A patch that " +
            "writes no column of its row (key, `$cas` and relation data only) and `touchMany` are " +
            "refused: a touch increments a counter.",
          "@db.column.version",
          "@db.column.version.token",
          "etag: string",
        ),
        nodeType: ["prop"],
        passedWhenReferred: false,
        multiple: false,
        validate(token, _args, doc) {
          return validateVersionToken(token, doc);
        },
      }),
    },
  },

  default: {
    $self: new AnnotationSpec({
      description: annotationExample(
        "Sets a static DB-level default value (used in the DDL `DEFAULT` clause and filled " +
          "by the SDK on insert). Write it as a literal of the field's type — a string, a " +
          "number or `true` / `false`. A string on a non-string field is parsed as JSON " +
          '(`@db.default "0"`, `@db.default "[]"`).',
        '@db.default "active"',
        "status: string",
        "",
        "@db.default 0",
        "attempts: number",
        "",
        "@db.default true",
        "enabled: boolean",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      argument: {
        name: "value",
        type: "value",
        description:
          "Static default value: a string, a number or a boolean that fits the field's type. " +
          "A string is used as-is on a string field and parsed as JSON on any other field " +
          '(objects and arrays: `@db.default "{}"`).',
      },
    }),

    increment: new AnnotationSpec({
      description: annotationExample(
        "Auto-incrementing integer default on a `number` or `long` field. Each adapter maps this to its native mechanism " +
          "(e.g., `AUTO_INCREMENT` in MySQL, `INTEGER PRIMARY KEY` in SQLite, counter collection in MongoDB). " +
          "On a `long` field the generated id is its integer text.",
        "@db.default.increment",
        "id: number.int",
        "",
        "// With optional start value:",
        "@db.default.increment 1000",
        "id: number.int",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      argument: {
        optional: true,
        name: "start",
        type: "number",
        description:
          "Starting value for the auto-increment sequence. Adapter-specific behavior; some adapters may ignore this.",
      },
      validate(token, args, doc) {
        const errors = validateFieldBaseType(token, doc, "db.default.increment", [
          "number",
          "long",
        ]);
        // Schema sync refuses a primary-key change that demotes an auto-increment
        // column (MySQL cannot keep AUTO_INCREMENT off a key) — flag it at compile time.
        const field = annotationTarget(token, doc);
        if (field && !effectiveAnnotationNames(field, doc).has("meta.id")) {
          errors.push({
            message: `@db.default.increment on a field without @meta.id — auto-increment columns must be primary-key columns for schema sync to manage them`,
            severity: 2,
            range: token.range,
          });
        }
        return errors;
      },
    }),

    uuid: new AnnotationSpec({
      description: annotationExample(
        "UUID generation default. Each adapter maps this to its native mechanism " +
          "(e.g., `DEFAULT (UUID())` in MySQL, `gen_random_uuid()` in PostgreSQL, app-level in SQLite).",
        "@db.default.uuid",
        "id: string.uuid",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      validate(token, args, doc) {
        return validateFieldBaseType(token, doc, "db.default.uuid", "string");
      },
    }),

    now: new AnnotationSpec({
      description: annotationExample(
        "Current timestamp default. Each adapter maps this to its native mechanism " +
          "(e.g., `DEFAULT CURRENT_TIMESTAMP` in MySQL, `DEFAULT now()` in PostgreSQL).",
        "@db.default.now",
        "createdAt: number.timestamp",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      validate(token, args, doc) {
        return validateFieldBaseType(token, doc, "db.default.now", ["number", "string"]);
      },
    }),

    store: new AnnotationSpec({
      description: annotationExample(
        "The store fills this value when an insert leaves it out — for a store that assigns " +
          "keys or other values itself (a remote service, a number range). The SDK never fills " +
          "it, the field may be left out of an insert or replace, and a value the caller does " +
          "send is passed to the adapter: the store decides. A store-filled key comes back in " +
          "`insertedId`. Valid only on a table whose adapter lists `store` in " +
          "`nativeDefaultFns()`; the bundled adapters do not." +
          "\n\n**Constraints:** a scalar field outside any `@db.json` value; no other " +
          "`@db.default*`, not the version column, a `@db.onUpdate.inc`, `@db.column.derived` " +
          "or `@db.encrypted` field.",
        "@meta.id",
        "@db.default.store",
        "orderNo: string",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      multiple: false,
      validate(token, _args, doc) {
        return validateDefaultStore(token, doc);
      },
    }),
  },

  onUpdate: {
    now: new AnnotationSpec({
      description: annotationExample(
        "Sets the field to the current time (epoch ms) on every update: patches " +
          "(`updateOne`, `bulkUpdate`, `updateMany`, HTTP `PATCH`) and replaces " +
          "(`replaceOne`, `bulkReplace`, `replaceMany`, HTTP `PUT`). The value is " +
          "written by the SDK in the same statement on every adapter and overrides a value " +
          "the payload carries. Inserts are not affected — combine with `@db.default.now` " +
          "(`number.timestamp.updated` applies both). Writes outside the SDK (raw SQL) " +
          "do not set it.",
        "@db.default.now",
        "@db.onUpdate.now",
        "updatedAt: number.timestamp",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      validate(token, args, doc) {
        const errors = validateFieldBaseType(token, doc, "@db.onUpdate.now", "number");
        if (!annotationTarget(token, doc)) return errors;
        errors.push(
          ...validateIncompatible(
            token,
            "@db.onUpdate.now",
            [
              ["meta.id", "the primary key identifies the row and is never updated"],
              ["db.column.version", "the version column is adapter-managed"],
            ],
            doc,
          ),
        );
        return errors;
      },
    }),

    inc: new AnnotationSpec({
      description: annotationExample(
        "A per-row **change counter**: `0` on insert (unless the insert supplies a value), " +
          "then `+1` in the same statement on every SDK update of the row — patches " +
          "(`updateOne`, `bulkUpdate`, `updateMany`, HTTP `PATCH`, including patches that write only " +
          "`@db.column.version.exempt` fields), replaces (`replaceOne`, `bulkReplace`, `replaceMany`, " +
          "HTTP `PUT`) and `touchMany`. A value the payload carries is ignored, so clients cannot " +
          "set it. An empty patch writes nothing and leaves it unchanged. It has no compare-and-set " +
          "and does not affect `@db.column.version`. Writes outside the SDK (raw SQL, native " +
          "`ON DELETE SET NULL` actions) do not move it." +
          "\n\n**Constraints:** a non-optional integer field at the top level of the table; " +
          "not the primary key, the version column, a `@db.onUpdate.now`, `@db.default*`, " +
          "`@db.json` or `@db.encrypted` field.",
        "@db.onUpdate.inc",
        "revision: number.int",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      multiple: false,
      validate(token, _args, doc) {
        return validateOnUpdateInc(token, doc);
      },
    }),
  },

  writable: {
    create: writableSpec(
      CREATE_ONLY_KEY,
      annotationExample(
        "The field is written **on create only**: an insert sets it, an update never " +
          "changes it. A patch (`updateOne`, `bulkUpdate`, `updateMany`, HTTP `PATCH`) or " +
          "replace (`replaceOne`, `bulkReplace`, `replaceMany`, HTTP `PUT`) that carries it " +
          "has the value dropped and keeps the stored one — or is refused with " +
          '`FIELD_NOT_WRITABLE` (HTTP 400) when the space is created with `unwritable: "reject"`. ' +
          "A replace may leave it out. The key a patch finds its row by is no write." +
          "\n\n**Constraints:** a top-level field of the table; not the primary key, the version " +
          "column, a `number.timestamp.created`, `@db.onUpdate.*`, `@db.column.derived`, " +
          "navigation or view field; not together with `@db.writable.update`.",
        "@db.writable.create",
        "orderType: string",
      ),
    ),
    update: writableSpec(
      UPDATE_ONLY_KEY,
      annotationExample(
        "The field is **never set on create**: an insert that carries it has the value " +
          "dropped (a `@db.default*` still fills the column) — or is refused with " +
          '`FIELD_NOT_WRITABLE` (HTTP 400) when the space is created with `unwritable: "reject"`. ' +
          "An insert's `null` is no value: dropped, never refused. An insert never requires " +
          "it. Patches and replaces write it as usual. Until then the field is empty: make it " +
          "optional or give it a `@db.default*` (the compiler warns)." +
          "\n\n**Constraints:** a top-level field of the table; not the primary key, the version " +
          "column, a `number.timestamp.created`, `@db.onUpdate.inc`, `@db.column.derived`, " +
          "navigation or view field; not together with `@db.writable.create`.",
        "@db.writable.update",
        "approvedBy?: string",
      ),
    ),
  },

  json: new AnnotationSpec({
    description: annotationExample(
      "Forces a field to be stored as a single JSON column instead of being flattened " +
        "into separate columns. Use on nested object fields that should remain as JSON " +
        "in the database. On a primitive field (string / number / boolean) it stores the " +
        "value as JSON too: SQL adapters filter the column only with `$exists` and never sort " +
        "it — drop `@db.json` to get a typed, sortable scalar column.\n\n" +
        "The column is always written as one value: a patch replaces it whole.",
      "@db.json",
      "metadata: { key: string, value: string }",
    ),
    nodeType: ["prop"],
    passedWhenReferred: false,
    validate(token, _args, doc) {
      const errors = [] as TMessages;
      const definition = annotationTarget(token, doc)?.getDefinition();

      // J1: warning on primitive types
      if (definition && isRef(definition)) {
        const unwound = doc.unwindRef(definition);
        if (unwound && isPrimitive(unwound.def)) {
          errors.push({
            message:
              "@db.json on a primitive field stores it as one JSON column — filterable only with $exists and never sortable; drop @db.json for a typed scalar column",
            severity: 2,
            range: token.range,
          });
        }
      }

      return errors;
    },
  }),

  ignore: new AnnotationSpec({
    description: annotationExample(
      "Excludes a field from the database schema. The field exists in the Atscript type " +
        "but has no column in the DB.",
      "@db.ignore",
      "displayName: string",
    ),
    nodeType: ["prop"],
    passedWhenReferred: false,
    validate(token, _args, doc) {
      if (!annotationTarget(token, doc)) return [];
      return validateIncompatible(
        token,
        "@db.ignore",
        [["meta.id", "a field cannot be both a primary key and excluded from the database"]],
        doc,
      );
    },
  }),

  encrypted: new AnnotationSpec({
    description: annotationExample(
      "Encrypts this field at rest. Values are AES-256-GCM encrypted by the core layer " +
        "before reaching the database and decrypted on read — transparent to application code.\n\n" +
        "Constraints: the field cannot be filtered, sorted, indexed, used as PK/FK, " +
        "patched with arithmetic ops, or referenced by search/vector/geo features.",
      "@db.encrypted",
      "apiToken?: string",
    ),
    nodeType: ["prop"],
    passedWhenReferred: false,
    multiple: false,
    validate(token, _args, doc) {
      const typeProblem = encryptedTypeSearchProblem(token, doc);
      const errors = validateIncompatible(token, "@db.encrypted", ENCRYPTED_INCOMPATIBLE, doc);
      return typeProblem ? [typeProblem, ...errors] : errors;
    },
  }),

  writeOnly: new AnnotationSpec({
    description: annotationExample(
      "Marks a field as write-only over HTTP: it may be set through insert/update/replace " +
        "payloads but NEVER appears in read responses — the readable controller excludes it " +
        "from every projection, rejects filtering/sorting/grouping on it, and `/meta` serves " +
        "its TYPE (flagged `writeOnly`) so client preflight validation and generated forms " +
        "still know its shape. The classic case is a sealed secret (pair with `@db.encrypted`): " +
        "writable via generic forms, unreadable by anyone.\n\n" +
        "Server-side code reading through `AtscriptDbTable` still sees the value — the seal is " +
        "an HTTP-layer contract, not a storage one. It cannot be combined with `@db.index.fulltext` " +
        "or `@db.column.searchable`: a search hit would reveal the sealed value.",
      "@db.writeOnly",
      "@db.encrypted",
      "credentials?: string",
    ),
    nodeType: ["prop"],
    passedWhenReferred: false,
    multiple: false,
    validate(token, _args, doc) {
      if (!annotationTarget(token, doc)) return [];
      const sealed = "search results would reveal the sealed value";
      return validateIncompatible(
        token,
        "@db.writeOnly",
        [
          ["meta.id", "the primary key must be readable"],
          ["db.index.fulltext", sealed],
          ["db.column.searchable", sealed],
        ],
        doc,
      );
    },
  }),
};

function columnCapability(capability: "filterable" | "sortable", verb: string): AnnotationSpec {
  const example =
    capability === "filterable"
      ? ["  @db.column.filterable", "  email: string"]
      : ["  @db.column.sortable", "  createdAt: number.timestamp"];
  return new AnnotationSpec({
    description: annotationExample(
      `Marks a column as ${capability} in the readable controller's query/pages endpoints. ` +
        `Relevant only when the host \`@db.table\` interface opts into strict mode with ` +
        `\`@db.table.${capability} 'manual'\`; otherwise ${verb} is open on every column the ` +
        "adapter can handle (default-open, back-compat) and the annotation is a no-op. Adapter " +
        "capability always wins: `@db.json` / array columns stay non-sortable (and non-filterable " +
        "on SQL adapters) even when annotated. `/meta.fields` advertises exactly what the gate " +
        "accepts; index-backed columns additionally carry the advisory `indexed` flag.",
      '@db.table "users"',
      `@db.table.${capability} "manual"`,
      "export interface User {",
      ...example,
      "}",
    ),
    nodeType: ["prop"],
    passedWhenReferred: false,
    multiple: false,
    validate(token, _args, doc) {
      const errors = [] as TMessages;
      if (!annotationTarget(token, doc)) return errors;
      const owner = getDbTableOwner(token, doc);
      if (!owner || owner.countAnnotations("db.table") === 0) {
        errors.push({
          message: `@db.column.${capability} is only valid on fields of a @db.table interface`,
          severity: 1,
          range: token.range,
        });
      }
      return errors;
    },
  });
}
