import type { AtscriptDoc, SemanticNode, TAnnotationsTree, TMessages, Token } from "@atscript/core";
import {
  AnnotationSpec,
  annotationExample,
  isGroup,
  isInterface,
  isPrimitive,
  isRef,
  isStructure,
} from "@atscript/core";
import {
  annotationTarget,
  effectiveAnnotationNames,
  effectiveAnnotations,
  findStoredField,
  getTypeFields,
  isArrayType,
  isNestedField,
  isNullMember,
  isNullableUnion,
  unparenthesized,
} from "@atscript/db/shared";

import {
  EXPIRE_UNITS,
  MAX_EXPIRE_SECONDS,
  TIME_SERIES_STEPS,
  expireSeconds,
} from "../lib/timeseries-options";

const SERIES = "db.mongo.timeseries";
const TIME = "db.mongo.timeseries.time";
const KEY = "db.mongo.timeseries.key";

/** What a time series collection has no counterpart for, on the interface. */
const TABLE_CONFLICTS: ReadonlyArray<readonly [annotation: string, why: string]> = [
  ["db.mongo.capped", "a collection is either capped or a time series"],
  [
    "db.mongo.collection",
    "it adds an `_id` primary key, and the rows of a time series have no key; leave it out",
  ],
  ["db.mongo.search.dynamic", "a time series has no search index"],
  ["db.mongo.search.static", "a time series has no search index"],
];

/** … and on a field, at any depth. */
const FIELD_CONFLICTS: ReadonlyMap<string, string> = new Map([
  ["db.index.unique", "a time series has no unique index"],
  ["db.index.fulltext", "a time series has no full-text index"],
  ["db.index.geo", "a time series has no geo search"],
  ["db.search.vector", "a time series has no vector index"],
  ["db.search.filter", "a time series has no vector index"],
  ["db.mongo.search.text", "a time series has no search index"],
  ["db.mongo.search.autocomplete", "a time series has no search index"],
  ["db.column.version", "the rows of a time series are never updated"],
]);

/** The time and the key are stored as they are, by the insert. */
const MARK_CONFLICTS: ReadonlyMap<string, string> = new Map([
  ["db.encrypted", "ciphertext cannot order or group the rows"],
  ["db.ignore", "it is not stored"],
  ["db.compute.host", "it is not stored"],
  ["db.column.derived", "it is not stored"],
  ["db.writable.update", "the insert could not set it"],
]);

/** Referential actions that would delete or change rows inside the parent's transaction. */
const WRITING_ACTIONS = new Set(["cascade", "setNull", "setDefault"]);

/** The one type a field holds: references, parentheses and a `| null` taken away. */
function fieldLeaf(prop: SemanticNode, doc: AtscriptDoc): SemanticNode | undefined {
  let node = prop.getDefinition();
  for (let depth = 0; node && depth < 16; depth++) {
    node = unparenthesized(node);
    if (isRef(node)) {
      node = doc.unwindRef(node)?.def;
      continue;
    }
    if (!isGroup(node) || node.op !== "|") return node;
    const values = node.unwrap().filter((member) => !isNullMember(member));
    if (values.length !== 1) return node;
    node = values[0];
  }
  return node;
}

/** Whether the field is marked as the time: its own mark, or the one its type brings (`T | null` too). */
function isTime(prop: SemanticNode, names: ReadonlySet<string>, doc: AtscriptDoc): boolean {
  if (names.has(TIME)) return true;
  const leaf = fieldLeaf(prop, doc);
  return isPrimitive(leaf) && leaf.config.annotations?.[TIME] === true;
}

const isOptional = (prop: SemanticNode, doc: AtscriptDoc): boolean =>
  prop.has("optional") || isNullableUnion(prop.getDefinition(), doc);

/** Whether a type is written as an id of its own (`string.uuid`), not as another table's key. */
function isOwnId(prop: SemanticNode, doc: AtscriptDoc): boolean {
  const names = effectiveAnnotationNames(prop, doc);
  if (names.has("db.default.uuid") || names.has("db.default.increment")) return true;
  const written = unparenthesized(prop.getDefinition());
  if (!isRef(written) || !isPrimitive(doc.unwindRef(written)?.def)) return false;
  // (`Device.id` names a field: a key of another table is what a series key is for)
  const leaf = fieldLeaf(prop, doc);
  const declared = doc.unwindRef(written)?.node;
  if (declared && !isPrimitive(declared)) return false;
  return isPrimitive(leaf) && (leaf.tags.has("uuid") || leaf.tags.has("objectId"));
}

/** Every rule of a time series table, over all of its fields (inherited ones included). */
function tableProblems(token: Token, doc: AtscriptDoc): TMessages {
  const out: TMessages = [];
  const report = (message: string, severity: 1 | 2 = 1) =>
    out.push({ message, severity, range: token.range });
  const owner = annotationTarget(token, doc);
  if (!isInterface(owner)) return out;

  if (owner.countAnnotations("db.table") === 0) {
    report("@db.mongo.timeseries requires @db.table on the same interface");
  }
  for (const [name, why] of TABLE_CONFLICTS) {
    if (owner.countAnnotations(name) > 0) {
      report(`@db.mongo.timeseries cannot coexist with @${name} — ${why}`);
    }
  }

  const times: Array<[string, SemanticNode]> = [];
  const keys: Array<[string, SemanticNode]> = [];
  for (const [name, prop] of getTypeFields(owner, doc) ?? []) {
    const names = effectiveAnnotationNames(prop, doc);
    if (isTime(prop, names, doc)) times.push([name, prop]);
    if (names.has(KEY)) keys.push([name, prop]);
    if (names.has("meta.id") || name === "_id") {
      report(
        `Field "${name}" is a primary key — the rows of a @db.mongo.timeseries table have none: they are read and deleted by filter`,
      );
    }
    for (const a of effectiveAnnotations(prop, doc)) {
      const action = a.args[0]?.text ?? "";
      if (
        (a.name === "db.rel.onDelete" || a.name === "db.rel.onUpdate") &&
        WRITING_ACTIONS.has(action)
      ) {
        report(
          `Field "${name}": @${a.name} "${action}" would write the rows of a @db.mongo.timeseries table in the parent's transaction — delete them by filter first`,
        );
      }
    }
  }
  findStoredField(owner, doc, (prop, path) => {
    const names = effectiveAnnotationNames(prop, doc);
    for (const [name, why] of FIELD_CONFLICTS) {
      if (names.has(name)) report(`Field "${path}": @${name} — ${why}`);
    }
    return undefined;
  });

  for (const [mark, fields] of [
    ["time", times],
    ["key", keys],
  ] as const) {
    for (const [name, prop] of fields) {
      const names = effectiveAnnotationNames(prop, doc);
      for (const [conflict, why] of MARK_CONFLICTS) {
        if (names.has(conflict)) {
          report(`The ${mark} field "${name}" cannot be @${conflict} — ${why}`);
        }
      }
    }
  }

  if (times.length !== 1) {
    report(
      times.length === 0
        ? "@db.mongo.timeseries needs the field that holds the time of a row: one field of type mongo.timeseries.time"
        : `@db.mongo.timeseries takes one time field, found ${times.map(([n]) => `"${n}"`).join(", ")}`,
    );
  }
  for (const [name, prop] of times) {
    const names = effectiveAnnotationNames(prop, doc);
    if (names.has(KEY)) report(`Field "${name}" cannot be both the time and the key`);
    if (isOptional(prop, doc)) report(`The time field "${name}" must be required`);
    const leaf = fieldLeaf(prop, doc);
    if (!(isPrimitive(leaf) && leaf.tags.has("timestamp"))) {
      report(`The time field "${name}" must be a number.timestamp`);
    }
    // MongoDB joins compare the stored date with the other table's number
    if (names.has("db.rel.FK")) report(`The time field "${name}" cannot be a foreign key`);
    if (names.has("db.json")) report(`The time field "${name}" cannot be @db.json`);
  }

  if (keys.length > 1) {
    report(
      `@db.mongo.timeseries takes one key field, found ${keys.map(([n]) => `"${n}"`).join(", ")} — put several values into one object field`,
    );
  }
  for (const [name, prop] of keys) {
    if (isOptional(prop, doc)) report(`The key field "${name}" must be required`);
    if (isArrayType(prop.getDefinition(), doc)) {
      report(`The key field "${name}" cannot be an array — use a scalar or an object`);
    }
    for (const [path, part] of keyParts(name, prop, doc)) {
      if (isOwnId(part, doc)) {
        report(
          `The key "${path}" looks unique per row: every value starts a series of its own, and many short series take several times the space — use what the rows are read by (a device, a customer)`,
          2,
        );
      }
    }
  }
  return out;
}

/** The key field itself, or the fields of an object one. */
function keyParts(
  name: string,
  prop: SemanticNode,
  doc: AtscriptDoc,
): Array<[string, SemanticNode]> {
  const leaf = fieldLeaf(prop, doc);
  if (!isStructure(leaf) && !isInterface(leaf)) return isGroup(leaf) ? [] : [[name, prop]];
  return [...(getTypeFields(leaf, doc) ?? [])].map(([part, node]) => [`${name}.${part}`, node]);
}

function topLevelOnly(annotation: string) {
  return (token: Token, _args: Token[], doc: AtscriptDoc): TMessages =>
    isNestedField(token, doc)
      ? [
          {
            message: `${annotation} must sit on a top-level field of the table`,
            severity: 1,
            range: token.range,
          },
        ]
      : [];
}

/** `@db.mongo.timeseries` and its marks. */
export const timeseriesAnnotations: TAnnotationsTree = {
  $self: new AnnotationSpec({
    description: annotationExample(
      "Stores the table as a **MongoDB time series collection**: many rows per key over time, written once — sensor readings, page counts per day.\n\n" +
        "- Rows are **inserted, read and deleted by filter**. Every other write (update, replace, an insert that ignores conflicts, any write inside a transaction) is refused with `INSERT_ONLY`, on every database.\n" +
        "- Needs one time field (type `mongo.timeseries.time`); the key (`@db.mongo.timeseries.key`) is what the rows are read by.\n" +
        "- The rows have no primary key: no `@meta.id`, no unique, full-text, geo, vector or search index, no version column.\n" +
        "- Other databases store an ordinary table; add `@db.index.plain` there if the reads need one.",
      '@db.table "readings"',
      '@db.mongo.timeseries "minute"',
      '@db.mongo.timeseries.expireAfter 90, "day"',
      "export interface Reading {",
      "    at: mongo.timeseries.time",
      "",
      "    @db.mongo.timeseries.key",
      "    sensorId: number.int",
      "",
      "    value: number",
      "}",
    ),
    nodeType: ["interface"],
    passedWhenReferred: false,
    multiple: false,
    argument: {
      optional: true,
      name: "step",
      type: "string",
      description:
        "The usual distance between two rows of one key (MongoDB `granularity`); `day` and `hour` are the coarsest. Defaults to `second`. " +
        "A coarser step is applied in place, a finer one needs a new collection.",
      values: [...TIME_SERIES_STEPS],
    },
    validate: (token, _args, doc) => tableProblems(token, doc),
  }),

  expireAfter: new AnnotationSpec({
    description: annotationExample(
      "MongoDB deletes the rows of a `@db.mongo.timeseries` table this long after their time (`expireAfterSeconds`). " +
        "Other databases keep them.",
      '@db.mongo.timeseries "day"',
      '@db.mongo.timeseries.expireAfter 760, "day"',
      "export interface PageCount { ... }",
    ),
    nodeType: ["interface"],
    passedWhenReferred: false,
    multiple: false,
    argument: [
      {
        optional: false,
        name: "value",
        type: "number",
        description: "How many units a row is kept: a positive integer, at most 50 years.",
      },
      {
        optional: false,
        name: "unit",
        type: "string",
        description: "The unit of the value.",
        values: [...EXPIRE_UNITS],
      },
    ],
    validate(token, args, doc) {
      const out: TMessages = [];
      const report = (message: string, range = token.range) =>
        out.push({ message, severity: 1, range });
      const owner = annotationTarget(token, doc);
      if (owner && owner.countAnnotations(SERIES) === 0) {
        report("@db.mongo.timeseries.expireAfter requires @db.mongo.timeseries");
      }
      const [value, unit] = args;
      const n = Number(value?.text);
      if (value && !(Number.isSafeInteger(n) && n > 0)) {
        report(
          `@db.mongo.timeseries.expireAfter takes a positive integer, got '${value.text}'`,
          value.range,
        );
      } else if (value && unit && expireSeconds(n, unit.text) > MAX_EXPIRE_SECONDS) {
        report("@db.mongo.timeseries.expireAfter is limited to 50 years", value.range);
      }
      return out;
    },
  }),

  time: new AnnotationSpec({
    description: annotationExample(
      "Marks the **time field** of a `@db.mongo.timeseries` table. The type `mongo.timeseries.time` brings it; write it yourself on a `number.timestamp`.\n\n" +
        "- The value is epoch milliseconds everywhere; MongoDB stores a date.\n" +
        "- A field declared by reference (`at: Reading.at`) inherits the mark; it counts in a `@db.mongo.timeseries` table only.",
      "@db.mongo.timeseries.time",
      "at: number.timestamp",
    ),
    nodeType: ["prop"],
    // (inherited by reference, as the type is)
    passedWhenReferred: true,
    multiple: false,
    validate: topLevelOnly("@db.mongo.timeseries.time"),
  }),

  key: new AnnotationSpec({
    description: annotationExample(
      "Marks the **key** of a `@db.mongo.timeseries` table (MongoDB `metaField`): what the rows are read by. A scalar or an object.\n\n" +
        "- Rows of one key are stored together, so a key with many rows each is small and fast. A value that is unique per row or nearly so makes the collection several times larger.",
      "@db.mongo.timeseries.key",
      "sensorId: number.int",
    ),
    nodeType: ["prop"],
    passedWhenReferred: false,
    multiple: false,
    validate: topLevelOnly("@db.mongo.timeseries.key"),
  }),
};
