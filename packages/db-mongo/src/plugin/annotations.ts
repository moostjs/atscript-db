import type {
  AtscriptDoc,
  SemanticNode,
  TAnnotationsTree,
  TAnnotationSpecConfig,
  TMessages,
} from "@atscript/core";
import {
  AnnotationSpec,
  isArray,
  isGroup,
  isInterface,
  isStructure,
  isRef,
  isPrimitive,
  annotationExample,
} from "@atscript/core";
import {
  annotationTarget,
  encryptedSearchProblem,
  findStoredField,
  primitiveBaseType,
  searchFieldVerdict,
} from "@atscript/db/shared";

import { dynamicSearchEncryptedMessage } from "../lib/search-messages";
import { timeseriesAnnotations } from "./timeseries";

/**
 * Atlas Search built-in analyzers, offered by completion. Not a closed list:
 * any name is accepted, and one Atlas does not know fails the schema sync.
 */
const analyzers = [
  "lucene.standard",
  "lucene.simple",
  "lucene.whitespace",
  "lucene.keyword",
  ...[
    "arabic",
    "armenian",
    "basque",
    "bengali",
    "brazilian",
    "bulgarian",
    "catalan",
    "chinese",
    "cjk",
    "czech",
    "danish",
    "dutch",
    "english",
    "finnish",
    "french",
    "galician",
    "german",
    "greek",
    "hindi",
    "hungarian",
    "indonesian",
    "irish",
    "italian",
    "japanese",
    "korean",
    "kuromoji",
    "latvian",
    "lithuanian",
    "morfologik",
    "nori",
    "norwegian",
    "persian",
    "polish",
    "portuguese",
    "romanian",
    "russian",
    "smartcn",
    "sorani",
    "spanish",
    "swedish",
    "thai",
    "turkish",
    "ukrainian",
  ].map((language) => `lucene.${language}`),
];

const analyzerScope = () => analyzers.map((value) => ({ value }));

const analyzerNote =
  "\n\nAny Atlas Search analyzer name is accepted (completion lists the built-in ones); " +
  "one Atlas does not know fails the schema sync.";

const tokenizations = ["edgeGram", "rightEdgeGram", "nGram"];

const searchStrategies = ["compound", "autocomplete", "text"];

const strategyDescription =
  "How `search()` matches a term against this index. Locks the query shape into the index — there is no query-time mode switching.\n\n" +
  "- `compound` (default) → rank exact-word hits above prefix hits: a wildcard `text` clause **plus** one `autocomplete` clause per autocomplete field. Degrades to plain `text` when the index has no autocomplete field.\n" +
  "- `autocomplete` → **prefix/typeahead only** — query just the autocomplete fields, no word-match ranking clause.\n" +
  "- `text` → **word matching only** — a single `text` operator over all string-mapped fields (autocomplete fields are matched via their companion `string` mapping).\n\n" +
  "To use the same data with a different strategy, declare a second index and select it per request with `$index`.";

const fuzzyDescription =
  "Maximum typo tolerance, applied **at query time** to the search operator.\n\n" +
  "- `0` (default) → no fuzzy matching (exact tokens).\n" +
  '- `1` → allows small typos (e.g., `"mongo"` ≈ `"mango"`).\n' +
  '- `2` → more typo tolerance (e.g., `"mongodb"` ≈ `"mangodb"`).\n\n' +
  "Atlas only accepts an edit distance of `1` or `2`; `0` simply disables fuzzy. " +
  "Can be overridden per request via the `$fuzzy` query control. " +
  "A whole-number term on an index with integer members (`@db.index.fulltext` integer fields) runs without it; a request `$fuzzy` still applies.";

/**
 * What a declared type holds besides strings (`"a number"`, `"an object"`),
 * or `undefined` when it holds strings only — `null` / `undefined` members
 * aside — or does not resolve (reported elsewhere). The one rule of the
 * Atlas Search field annotations that map a field as `string`: a string,
 * string literals, or an array of them.
 */
function nonStringValue(
  node: SemanticNode | undefined,
  doc: AtscriptDoc,
  depth = 0,
): string | undefined {
  if (!node || depth > 16) return undefined;
  // (entity checks, not type guards: a const / type node is a plain `SemanticNode` to TypeScript)
  if (node.entity === "const") {
    return node.token("identifier")?.type === "text" ? undefined : `the literal ${node.id}`;
  }
  if (isPrimitive(node)) {
    // (an object id is an id, wherever it sits)
    if (node.tags.has("mongo") && node.tags.has("objectId")) return "a mongo.objectId";
    const base = primitiveBaseType(node);
    if (base === undefined || base === "string" || base === "null" || base === "void") {
      return undefined;
    }
    if (base === "any") return "an unknown value";
    if (base === "number" && node.tags.has("int")) return "an integer";
    return `${/^[aeiou]/.test(base) ? "an" : "a"} ${base}`;
  }
  if (isRef(node)) {
    if (!node.hasChain && node.id === "null") return undefined;
    return nonStringValue(doc.unwindType(node.id!, node.chain)?.def, doc, depth + 1);
  }
  if (isArray(node)) {
    const item = nonStringValue(node.getDefinition(), doc, depth + 1);
    return item && `${item} in an array`;
  }
  if (node.entity === "type") return nonStringValue(node.getDefinition(), doc, depth + 1);
  // (before groups: a structure is a group of its props too)
  if (isInterface(node) || isStructure(node)) return "an object";
  // (a union, an intersection, parentheses, a tuple: every item)
  if (isGroup(node)) {
    for (const member of node.unwrap()) {
      const found = nonStringValue(member, doc, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * `validate` of a field annotation that maps the field as an Atlas Search
 * `string`: the ciphertext refusal, then the rule that the field's declared
 * type holds strings only.
 */
function stringMappingValidate(annotation: string): TAnnotationSpecConfig["validate"] {
  return (token, _args, doc) => {
    const messages: TMessages = [];
    const ciphertext = encryptedSearchProblem(token, doc, annotation);
    if (ciphertext) messages.push(ciphertext);
    const field = token.parentNode!;
    // (the prop's type — or, in an `annotate` block, the type of the prop the entry names)
    const target = doc.annotatedDefinition(field);
    const held = target && nonStringValue(target.def, target.doc);
    if (held) {
      // (an integer — `number.int`, `@expect.int`, `@db.default.increment` — can join a
      // fulltext index instead)
      // (the field it lands on — in an `annotate` block, the field the entry names)
      const described = annotationTarget(token, doc);
      const verdict = described && searchFieldVerdict(described, doc);
      const instead =
        verdict && "kind" in verdict && verdict.kind === "integer"
          ? "to match it by exact number, list it in @db.index.fulltext; for text search, annotate a string field"
          : "annotate a string field instead";
      const name = isRef(field)
        ? [field.id, ...field.chain.map((c) => c.text)].join(".")
        : field.id;
      messages.push({
        message: `${annotation} on "${name}" needs a field whose declared type holds only strings (a string, string literals, or an array of them), and this field holds ${held}; ${instead}`,
        severity: 1,
        range: token.range,
      });
    }
    return messages;
  };
}

/**
 * MongoDB-specific annotations.
 *
 * Merged into the global config under `{ db: { mongo: ... } }` so they
 * live alongside core's `@db.table`, `@db.index.*`, etc.
 *
 * Annotations removed (now in core):
 * - `@mongo.index.plain` → use `@db.index.plain`
 * - `@mongo.index.unique` → use `@db.index.unique`
 * - `@db.mongo.index.text` → use `@db.index.fulltext` (with optional weight arg)
 * - `@db.mongo.patch.strategy` → use `@db.patch.strategy`
 * - `@db.mongo.array.uniqueItems` → use `@expect.array.uniqueItems`
 * - `@db.mongo.autoIndexes` → removed (use explicit syncIndexes() calls)
 * - `@db.mongo.search.vector` → use `@db.search.vector` (generic, in @atscript/db/plugin)
 * - `@db.mongo.search.filter` → use `@db.search.filter` (generic, in @atscript/db/plugin)
 */
export const annotations: TAnnotationsTree = {
  collection: new AnnotationSpec({
    description: annotationExample(
      "Marks an interface as a **MongoDB collection**.\n\n" +
        '- Use together with `@db.table "name"` which provides the collection name.\n' +
        "- Automatically injects a **non-optional** `_id` field if not explicitly defined.\n" +
        "- `_id` must be of type **`string`**, **`number`**, or **`mongo.objectId`**.",
      '@db.table "users"',
      "@db.mongo.collection",
      "export interface User {",
      "    _id: mongo.objectId",
      "    email: string.email",
      "}",
    ),
    nodeType: ["interface"],
    passedWhenReferred: false,
    validate(token, args, doc) {
      const parent = token.parentNode;
      const struc = parent?.getDefinition();
      const errors = [] as TMessages;
      if (isInterface(parent) && parent.props.has("_id") && isStructure(struc)) {
        const _id = parent.props.get("_id")!;
        const isOptional = !!_id.token("optional");
        if (isOptional) {
          errors.push({
            message: `[db.mongo] _id can't be optional in Mongo Collection`,
            severity: 1,
            range: _id.token("identifier")!.range,
          });
        }
        const definition = _id.getDefinition();
        if (!definition) {
          return errors;
        }
        let wrongType = false;
        let exactKind: string | undefined;
        if (isRef(definition)) {
          const def = doc.unwindType(definition.id!, definition.chain)?.def;
          if (isPrimitive(def) && !["string", "number"].includes(def.config.type as string)) {
            wrongType = true;
            const type = def.config.type as string;
            if (type === "long" || type === "decimal") exactKind = type;
          }
        } else {
          wrongType = true;
        }
        if (wrongType) {
          errors.push({
            message:
              `[db.mongo] _id must be of type string, number or mongo.objectId` +
              (exactKind ? ` — a ${exactKind} key is another @meta.id field next to _id` : ""),
            severity: 1,
            range: _id.token("identifier")!.range,
          });
        }
      }
      return errors;
    },
    modify(token, _args, _doc) {
      // add _id property if not exists
      const parent = token.parentNode;
      const struc = parent?.getDefinition();
      if (isInterface(parent) && !parent.props.has("_id") && isStructure(struc)) {
        struc.addVirtualProp({
          name: "_id",
          type: "mongo.objectId",
          documentation: "Mongodb Primary Key ObjectId",
        });
      }
    },
  }),

  capped: new AnnotationSpec({
    description: annotationExample(
      "Creates a **capped collection** with a fixed maximum size.\n\n" +
        "- Capped collections have fixed size and maintain insertion order.\n" +
        "- Ideal for logs, event streams, and cache-like data.\n" +
        '- Changing the cap size requires dropping and recreating the collection — use `@db.sync.method "drop"` to allow this.',
      '@db.table "logs"',
      "@db.mongo.collection",
      "@db.mongo.capped 10485760, 10000",
      '@db.sync.method "drop"',
      "export interface LogEntry {",
      "    message: string",
      "    timestamp: number",
      "}",
    ),
    nodeType: ["interface"],
    passedWhenReferred: false,
    multiple: false,
    argument: [
      {
        optional: false,
        name: "size",
        type: "number",
        description: "Maximum size of the collection in **bytes**.",
      },
      {
        optional: true,
        name: "max",
        type: "number",
        description:
          "Maximum number of documents in the collection. If omitted, only the byte size limit applies.",
      },
    ],
  }),

  timeseries: timeseriesAnnotations,

  search: {
    dynamic: new AnnotationSpec({
      description: annotationExample(
        "Creates a **dynamic MongoDB Search Index** that applies to the entire collection.\n\n" +
          "- **Indexes all text fields automatically** (no need to specify fields).\n" +
          "- Supports **language analyzers** for text tokenization.\n" +
          "- Enables **fuzzy search** (typo tolerance) if needed.",
        '@db.mongo.search.dynamic "lucene.english", 1',
        "export interface MongoCollection {}",
      ),
      nodeType: ["interface"],
      passedWhenReferred: false,
      multiple: false,
      validate(token, _args, doc) {
        // A dynamic mapping indexes every string field — ciphertext included
        // (the interface it lands on — in an `annotate` block, the one the block writes into)
        const encrypted = findStoredField(annotationTarget(token, doc), doc, (prop, path) =>
          prop.countAnnotations("db.encrypted") > 0 ? path : undefined,
        );
        if (!encrypted) return [];
        return [
          {
            message: dynamicSearchEncryptedMessage(encrypted),
            severity: 1,
            range: token.range,
          },
        ];
      },
      argument: [
        {
          optional: true,
          name: "analyzer",
          type: "string",
          description:
            'The **text analyzer** for tokenization. Defaults to `"lucene.standard"`.\n\n' +
            '**Available options:** `"lucene.standard"`, `"lucene.english"`, `"lucene.spanish"`, etc.' +
            analyzerNote,
          valueScope: analyzerScope,
        },
        {
          optional: true,
          name: "fuzzy",
          type: "number",
          description: fuzzyDescription,
        },
      ],
    }),

    static: new AnnotationSpec({
      description: annotationExample(
        "Defines a **MongoDB Atlas Search Index** for the collection. The props can refer to this index using `@db.mongo.search.text` annotation.\n\n" +
          "- **Creates a named search index** for full-text search.\n" +
          "- **Specify analyzers and fuzzy search** behavior at the index level.\n" +
          "- **Fields must explicitly use `@db.mongo.search.text`** to be included in this search index.",
        '@db.mongo.search.static "lucene.english", 1, "mySearchIndex"',
        "export interface MongoCollection {}",
      ),
      nodeType: ["interface"],
      passedWhenReferred: false,
      multiple: true,
      argument: [
        {
          optional: true,
          name: "analyzer",
          type: "string",
          description:
            'The text analyzer for tokenization. Defaults to `"lucene.standard"`.\n\n' +
            '**Available options:** `"lucene.standard"`, `"lucene.english"`, `"lucene.spanish"`, `"lucene.german"`, etc.' +
            analyzerNote,
          valueScope: analyzerScope,
        },
        {
          optional: true,
          name: "fuzzy",
          type: "number",
          description: fuzzyDescription,
        },
        {
          optional: true,
          name: "indexName",
          type: "string",
          description:
            'The name of the search index. Fields must reference this name using `@db.mongo.search.text` or `@db.mongo.search.autocomplete`. If not set, defaults to `"DEFAULT"`.',
        },
        {
          optional: true,
          name: "strategy",
          type: "string",
          description: strategyDescription,
          values: searchStrategies,
        },
      ],
    }),

    text: new AnnotationSpec({
      description: annotationExample(
        "Marks a field to be **included in a MongoDB Atlas Search Index** defined by `@db.mongo.search.static`.\n\n" +
          "- **The field has to reference an existing search index name**.\n" +
          "- If index name is not defined, a new search index with default attributes will be created.\n" +
          "- The field's declared type must hold only **strings** (a string, string literals, or an array of them); any other type is a compile error. To search an integer by exact number, use `@db.index.fulltext`.",
        '@db.mongo.search.text "lucene.english", "mySearchIndex"',
        "firstName: string",
      ),
      nodeType: ["prop"],
      validate: stringMappingValidate("@db.mongo.search.text"),
      passedWhenReferred: false,
      multiple: true,
      argument: [
        {
          optional: true,
          name: "analyzer",
          type: "string",
          description:
            'The text analyzer for tokenization. Defaults to `"lucene.standard"`.\n\n' +
            '**Available options:** `"lucene.standard"`, `"lucene.english"`, `"lucene.spanish"`, `"lucene.german"`, etc.' +
            analyzerNote,
          valueScope: analyzerScope,
        },
        {
          optional: true,
          name: "indexName",
          type: "string",
          description:
            'The **name of the search index** defined in `@db.mongo.search.static`. This links the field to the correct index. If not set, defaults to `"DEFAULT"`.',
        },
      ],
    }),

    autocomplete: new AnnotationSpec({
      description: annotationExample(
        "Marks a field for **prefix / typeahead (as-you-type)** matching in a MongoDB Atlas Search Index.\n\n" +
          "- Indexes the field as the Atlas **`autocomplete`** type, **and** double-maps it as `string` so exact-word hits still rank.\n" +
          '- Lets `search()` match partial words: with the default `edgeGram` tokenization, `"art"` matches `"Artem"` **as you type** (no whole word required).\n' +
          "- Use `nGram` tokenization for true mid-word (infix/substring) matching at higher index cost.\n" +
          "- Like `@db.mongo.search.text`, the field joins the index named by `indexName` (or the default index).\n" +
          "- The field's declared type must hold only **strings** (a string, string literals, or an array of them); any other type is a compile error.",
        '@db.mongo.search.autocomplete "users"',
        "username: string",
      ),
      nodeType: ["prop"],
      validate: stringMappingValidate("@db.mongo.search.autocomplete"),
      passedWhenReferred: false,
      multiple: true,
      argument: [
        {
          optional: true,
          name: "indexName",
          type: "string",
          description:
            'The **name of the search index** (defined by `@db.mongo.search.static`) this field joins. If not set, defaults to `"DEFAULT"`.',
        },
        {
          optional: true,
          name: "tokenization",
          type: "string",
          description:
            "How the field is tokenized for partial matching:\n\n" +
            '- `"edgeGram"` (default) → **prefix** matching from the start of each word (`"art"` → `"Artem"`).\n' +
            '- `"nGram"` → **substring/infix** matching anywhere inside a word (`"tem"` → `"Artem"`); larger index, slower builds.\n' +
            '- `"rightEdgeGram"` → **suffix** matching from the end of each word.',
          values: tokenizations,
        },
        {
          optional: true,
          name: "minGrams",
          type: "number",
          description: "Minimum number of characters per indexed sequence. Defaults to `2`.",
        },
        {
          optional: true,
          name: "maxGrams",
          type: "number",
          description: "Maximum number of characters per indexed sequence. Defaults to `15`.",
        },
        {
          optional: true,
          name: "foldDiacritics",
          type: "boolean",
          description:
            'Whether to fold (ignore) diacritics so `"café"` matches `"cafe"`. Defaults to `true`.',
        },
        {
          optional: true,
          name: "analyzer",
          type: "string",
          description:
            'The text analyzer for the companion `string` mapping. Defaults to `"lucene.standard"`.' +
            analyzerNote,
          valueScope: analyzerScope,
        },
      ],
    }),
  },
};
