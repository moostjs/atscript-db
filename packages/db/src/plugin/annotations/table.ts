import { AnnotationSpec, annotationExample } from "@atscript/core";
import type { TAnnotationsTree } from "@atscript/core";
import type { TMessages } from "@atscript/core";
import type { AtscriptDoc, SemanticNode, Token } from "@atscript/core";
import { isInterface } from "@atscript/core";
import {
  annotationTarget,
  droppedOwner,
  effectiveAnnotationNames,
  effectiveAnnotations,
  fkGroup,
  getAnnotationAlias,
  getTypeFields,
  inheritedForeignRelations,
  isNullableUnion,
  isOwnerValued,
  overriddenInherited,
} from "../../shared/annotation-utils";
import {
  APPEND_ONLY_DROP,
  APPEND_ONLY_SERIES,
  appendOnlyActionProblem,
  WRITING_ACTIONS,
} from "../../shared/insert-only";
import {
  OWNER_ACTION_ANNOTATIONS,
  OWNER_CHANGING_ACTIONS,
  OWNER_INCOMPATIBLE,
  ownerFieldMessage,
} from "../../shared/owner-rules";
import { hasAnyViewAnnotation } from "../../shared/validation-utils";
import { findStoredField, viewFieldSeals } from "../../shared/view-validation";
import { fieldScopes, ownerFieldValues } from "../lsp-scopes";
import { inheritedVersionProblems } from "./column";
import { inheritedForeignKeyProblems } from "./rel";

export const dbTableAnnotations: TAnnotationsTree = {
  table: {
    filterable: tableCapability("filterable"),

    sortable: tableCapability("sortable"),

    $self: new AnnotationSpec({
      description: annotationExample(
        "Marks an interface as a database-persisted entity (table in SQL, collection in MongoDB). " +
          "If the name argument is omitted, the adapter derives the table name from the interface name.",
        '@db.table "users"',
        "export interface User { ... }",
      ),
      nodeType: ["interface"],
      passedWhenReferred: false,
      argument: {
        optional: true,
        name: "name",
        type: "string",
        description: "Table/collection name. If omitted, derived from interface name.",
      },
      validate(token, _args, doc) {
        const errors = [] as TMessages;
        const owner = annotationTarget(token, doc);
        if (!owner) return errors;
        // VW6: Cannot be both @db.table and @db.view
        if (hasAnyViewAnnotation(owner)) {
          errors.push({
            message: "An interface cannot be both a @db.table and a @db.view",
            severity: 1,
            range: token.range,
          });
        }
        // The fields a declared table inherits (an annotate block's @db.table
        // does not check them)
        if (isInterface(token.parentNode) && token.parentNode.hasExtends) {
          errors.push(...inheritedForeignRelations(token, doc));
          errors.push(...inheritedVersionProblems(owner, doc, token.range));
          errors.push(...inheritedForeignKeyProblems(owner, doc, token.range));
          const dropped = droppedOwner(token.parentNode, doc);
          if (dropped) {
            errors.push({
              message:
                `The rows of "${dropped.base}" belong to an owner, and an interface that extends it does not inherit that — ` +
                `repeat ${dropped.fields.map((field) => `@db.table.ownedBy '${field}'`).join(" and ")} here`,
              severity: 1,
              range: token.range,
            });
          }
        }
        return errors;
      },
    }),

    renamed: new AnnotationSpec({
      description: annotationExample(
        "Specifies the previous table name for table rename migration. " +
          "The sync engine generates ALTER TABLE RENAME instead of drop+create.",
        '@db.table "app_users"',
        '@db.table.renamed "users"',
        "export interface User { ... }",
      ),
      nodeType: ["interface"],
      passedWhenReferred: false,
      argument: {
        name: "oldName",
        type: "string",
        description: "The previous table/collection name.",
      },
      validate(token, _args, doc) {
        const errors = [] as TMessages;
        const owner = annotationTarget(token, doc);
        if (owner && owner.countAnnotations("db.table") === 0) {
          errors.push({
            message: "@db.table.renamed requires @db.table on the same interface",
            severity: 1,
            range: token.range,
          });
        }
        return errors;
      },
    }),

    appendOnly: new AnnotationSpec({
      description: annotationExample(
        "Rows of this table are inserted and read, **never changed or removed**: for a ledger, an audit log, an inbox of events." +
          "\n\n" +
          "- Every update, replace, patch and delete throws `INSERT_ONLY`, on every adapter — also a nested write of a related table that would change or remove rows here. " +
          "The HTTP controller offers `POST` and the reads.\n" +
          "- Keys, unique indexes, transactions, `onConflict`, nested inserts and guards work as on any table.\n" +
          "- A foreign key of the table takes no `cascade`, `setNull` or `setDefault`: use `@db.rel.onDelete 'restrict'`.\n" +
          "- It holds for writes through Atscript DB. SQL of your own is not stopped: use a database trigger for that.",
        '@db.table "ledger_entries"',
        "@db.table.appendOnly",
        "export interface LedgerEntry { ... }",
      ),
      nodeType: ["interface"],
      passedWhenReferred: false,
      validate: (token, _args, doc) =>
        appendOnlyProblems(annotationTarget(token, doc), doc).map(([severity, message]) => ({
          severity,
          message,
          range: token.range,
        })),
    }),

    ownedBy: new AnnotationSpec({
      description: annotationExample(
        "Names the field that says **whose a row is** — for a table that many customers (tenants) share." +
          "\n\n" +
          "- The table then answers nothing by itself: `table.of(tenantId)` works on the rows of one owner, " +
          "`table.ofAll()` on the rows of all, on purpose. Forgetting it throws `OWNER_MISSING`.\n" +
          "- `of()` adds the owner to every read, count, search, change and delete, fills it into new rows, and never changes it.\n" +
          "- Repeat the annotation for an owner of several fields: `table.of({ tenantId, bookId })`.\n" +
          "- The field is required, a string or a number of the interface itself.\n" +
          "- An HTTP controller of the table must implement `rowOwner()`.",
        '@db.table "invoices"',
        '@db.table.ownedBy "tenantId"',
        "export interface Invoice {",
        "  @meta.id",
        "  id: string",
        "  tenantId: Tenant.id",
        "}",
      ),
      nodeType: ["interface"],
      passedWhenReferred: false,
      multiple: true,
      mergeStrategy: "append",
      argument: {
        name: "field",
        type: "string",
        description: "Name of the field that holds the owner of a row.",
        valueScope: ownerFieldValues,
        fieldScope: fieldScopes.ownerField,
      },
      validate: ownedByProblems,
    }),

    preferredId: {
      uniqueIndex: new AnnotationSpec({
        description: annotationExample(
          "Selects a unique index as the table's preferred row identifier. " +
            "When the unique-index name is omitted, the first declared unique-index group wins.",
          "@db.table",
          '@db.table.preferredId.uniqueIndex "by_slug"',
          "export interface Post {",
          '  @db.index.unique "by_slug"',
          "  slug: string",
          "}",
        ),
        nodeType: ["interface"],
        passedWhenReferred: false,
        multiple: false,
        argument: {
          optional: true,
          name: "name",
          type: "string",
          description: "Unique-index group name. If omitted, the first declared group is used.",
        },
        validate(token, args, doc) {
          const errors = [] as TMessages;
          const owner = annotationTarget(token, doc);
          if (!owner) return errors;

          if (hasAnyViewAnnotation(owner)) {
            errors.push({
              message:
                "@db.table.preferredId.uniqueIndex is not supported on @db.view interfaces (views have no unique-index declarations).",
              severity: 1,
              range: token.range,
            });
          }

          if (owner.countAnnotations("db.table") === 0) {
            errors.push({
              message: "@db.table.preferredId.uniqueIndex requires @db.table on the same interface",
              severity: 1,
              range: token.range,
            });
          }

          const groups = collectUniqueIndexGroups(owner, doc);
          if (groups.length === 0) {
            errors.push({
              message:
                "@db.table.preferredId.uniqueIndex requires at least one @db.index.unique on a prop of this interface.",
              severity: 1,
              range: token.range,
            });
            return errors;
          }

          const requestedName = args[0]?.text;
          if (requestedName !== undefined && !groups.some((group) => group === requestedName)) {
            errors.push({
              message:
                `@db.table.preferredId.uniqueIndex("${requestedName}") does not match any declared ` +
                `@db.index.unique on this interface; declared groups: ${JSON.stringify(groups)}.`,
              severity: 1,
              range: args[0]!.range,
            });
          }

          if (requestedName === undefined && groups.length >= 2) {
            errors.push({
              message:
                "@db.table.preferredId.uniqueIndex without a name uses the first declared unique-index group; " +
                "this can shift if props are reordered.",
              severity: 2,
              range: token.range,
            });
          }

          return errors;
        },
      }),
    },
  },

  schema: new AnnotationSpec({
    description: annotationExample(
      "Assigns the entity to a database schema/namespace.",
      '@db.table "users"',
      '@db.schema "auth"',
      "export interface User { ... }",
    ),
    nodeType: ["interface"],
    passedWhenReferred: false,
    argument: {
      name: "name",
      type: "string",
      description: "Schema/namespace name.",
    },
  }),

  space: new AnnotationSpec({
    description: annotationExample(
      "Binds the entity to a named database space (a `DbSpace` — one per " +
        "physical database) for apps running more than one database at once " +
        "(e.g. MongoDB + PostgreSQL). Absent means the default space." +
        "\n\n" +
        "Consumed by the generated model manifest (grouping in `modelsBySpace`) " +
        "and by `@TableController(Model)` token binding, which resolves the " +
        "space registered under this name via `provideDbSpace(space, name)`.",
      '@db.table "feed_runs"',
      '@db.space "analytics"',
      "export interface FeedRun { ... }",
    ),
    nodeType: ["interface"],
    passedWhenReferred: false,
    argument: {
      name: "name",
      type: "string",
      description: 'Space name (matches `provideDbSpace(space, name)`). Default: "default".',
    },
  }),

  http: {
    path: new AnnotationSpec({
      description: annotationExample(
        "HTTP endpoint path where this table is served. " +
          "Used by the UI for value-help on FK fields. " +
          "After app.init() the app publishes the canonical controller route here at runtime; " +
          "a model mounted on several routes needs `canonical: true` on one of its controllers " +
          "(or declare this annotation and mount that controller without an explicit prefix).",
        '@db.table "authors"',
        '@db.http.path "/authors"',
        "export interface Author { ... }",
      ),
      nodeType: ["interface"],
      passedWhenReferred: false,
      argument: {
        name: "path",
        type: "string",
        description: "Relative HTTP path (e.g., '/authors')",
      },
    }),

    offline: new AnnotationSpec({
      description: annotationExample(
        "The rows of this table **may be kept on the device of a user**, to be read without a network. " +
          "It has an effect in an app that gives its client a store (`createOfflineStore()`)." +
          "\n\n" +
          "- **Without argument**: what the user has seen, for 7 days.\n" +
          "- **`'all'`**: the whole table, as far as the user may read it. For small tables, up to 5,000 rows: " +
          "search, filters, sorting and totals then work without a network, also for rows never seen.\n" +
          "- Rows on the device are not encrypted. Leave the annotation out for data that must not lie on a shared computer.\n" +
          "- Rows of a table without the annotation are never kept, also not as related rows (`$with`). " +
          "The annotation of a view covers all its fields, also those from tables without it.",
        '@db.table "products"',
        "@db.http.offline 'all'",
        "export interface Product { ... }",
      ),
      nodeType: ["interface"],
      passedWhenReferred: false,
      argument: {
        optional: true,
        name: "rows",
        type: "string",
        description: "'all': keep the whole table, not only the rows that the user has seen.",
        values: ["all"],
      },
      validate: offlineProblems,
    }),
  },

  sync: {
    method: new AnnotationSpec({
      description: annotationExample(
        "Controls how the sync engine handles structural changes that cannot be applied via ALTER TABLE." +
          "\n\n" +
          '- `"recreate"` — lossless: create temp table, copy data, drop old, rename.\n' +
          '- `"drop"` — lossy: drop table entirely and create from scratch.\n\n' +
          "Without this annotation, structural changes fail with an error requiring manual intervention.",
        '@db.sync.method "drop"',
        "interface Logs { ... }",
      ),
      nodeType: ["interface"],
      passedWhenReferred: false,
      argument: {
        name: "method",
        type: "string",
        description: 'Sync method: "drop" (lossy) or "recreate" (lossless with data copy).',
        values: ["drop", "recreate"],
      },
    }),
  },

  depth: {
    limit: new AnnotationSpec({
      description: annotationExample(
        "Security guard on nested-write payloads. `N` is a non-negative integer declaring " +
          "the maximum depth a client may nest related rows (`@db.rel.from`, `@db.rel.via`, " +
          "`@db.rel.to`) in insert, replace, or patch payloads. Writes deeper than `N` are rejected at the server boundary with " +
          "HTTP 400 before any DB access.\n\n" +
          "**Default when absent:** `0` — any nested-write payload is rejected. Authors opt in " +
          "explicitly to `N >= 1` when they want the server to accept deep writes. This is a " +
          "security / blast-radius control, not a performance knob. Linking a row by its key " +
          "needs no opt-in, and a table call in your own code may nest `@db.rel.to` objects " +
          "without it.\n\n" +
          "**Scope:** affects only write acceptance. Has no effect on `/meta` serialization, " +
          "read/query paths, or wire shape — the meta endpoint always ships FK refs as the " +
          "shallow `{ id, metadata }` shape regardless of this annotation.",
        '@db.table "authors"',
        "@db.depth.limit 2",
        "export interface Author { ... }",
      ),
      nodeType: ["interface"],
      passedWhenReferred: false,
      multiple: false,
      argument: {
        name: "depth",
        type: "number",
        description: "Non-negative integer: maximum nesting depth accepted for nested writes.",
      },
      validate(token, args, doc) {
        const errors = [] as TMessages;
        const owner = annotationTarget(token, doc);
        if (!owner) return errors;

        // D1: Must be on a @db.table interface
        if (owner.countAnnotations("db.table") === 0) {
          errors.push({
            message: "@db.depth.limit is only valid on @db.table interfaces",
            severity: 1,
            range: token.range,
          });
        }

        // D2: Must not appear more than once on the same interface
        if (owner.countAnnotations("db.depth.limit") > 1) {
          errors.push({
            message: "Multiple @db.depth.limit annotations on the same interface",
            severity: 1,
            range: token.range,
          });
        }

        // D3: Argument must be a non-negative integer
        const raw = args[0]?.text;
        if (raw !== undefined) {
          const num = Number(raw);
          if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0) {
            errors.push({
              message: `@db.depth.limit depth must be a non-negative integer, got '${raw}'`,
              severity: 1,
              range: args[0]!.range,
            });
          }
        }

        return errors;
      },
    }),
  },
};

/** What an append-only table cannot be, over all of its fields (inherited ones included). */
function appendOnlyProblems(
  owner: SemanticNode | undefined,
  doc: AtscriptDoc,
): Array<[severity: 1 | 2, message: string]> {
  if (!isInterface(owner)) return [];
  if (owner.countAnnotations("db.table") === 0) {
    return [[1, "@db.table.appendOnly requires @db.table on the same interface"]];
  }
  const out: Array<[1 | 2, string]> = [];
  if (owner.countAnnotations("db.mongo.timeseries") > 0) out.push([1, APPEND_ONLY_SERIES]);
  if (owner.annotations?.some((a) => a.name === "db.sync.method" && a.args[0]?.text === "drop")) {
    out.push([1, APPEND_ONLY_DROP]);
  }
  const overridden = overriddenInherited(owner, doc);
  for (const [field, prop] of getTypeFields(owner, doc) ?? []) {
    const annotations = overridden.get(field)?.annotations ?? effectiveAnnotations(prop, doc);
    for (const { name, args } of annotations) {
      const action = args[0]?.text;
      if (name === "db.rel.onDelete" || name === "db.rel.onUpdate") {
        if (action && WRITING_ACTIONS.has(action)) {
          out.push([1, appendOnlyActionProblem(field, name.slice("db.rel.".length), action)]);
        }
      } else if (name === "db.writable.update") {
        out.push([
          2,
          `Field "${field}" never gets a value: only an update may set it (@db.writable.update), and a @db.table.appendOnly table has none`,
        ]);
      }
    }
  }
  return out;
}

/** What is wrong with a `@db.table.ownedBy`: where it stands, and the field it names. */
function ownedByProblems(token: Token, args: Token[], doc: AtscriptDoc): TMessages {
  const owner = annotationTarget(token, doc);
  if (!owner) return [];
  if (owner.countAnnotations("db.table") === 0 && owner.countAnnotations("db.view") === 0) {
    const message = "@db.table.ownedBy requires @db.table or @db.view on the same interface";
    return [{ message, severity: 1, range: token.range }];
  }
  const arg = args[0];
  const name = arg?.text;
  if (!arg || name === undefined) return [];
  const error = (message: string): TMessages => [{ message, severity: 1, range: arg.range }];
  const named = owner.annotations?.filter(
    (a) => a.name === "db.table.ownedBy" && a.args[0]?.text === name,
  );
  if (named && named.length > 1 && named[0]!.token !== token) {
    return error(ownerFieldMessage.repeated(name));
  }
  const field = getTypeFields(owner, doc)?.get(name);
  if (!field) return error(ownerFieldMessage.unknown(name, owner.id ?? ""));
  const overridden = overriddenInherited(owner, doc);
  const annotations = overridden.get(name)?.annotations ?? effectiveAnnotations(field, doc);
  for (const [annotation, why] of OWNER_INCOMPATIBLE) {
    if (annotations.some((a) => a.name === annotation)) {
      return error(ownerFieldMessage.incompatible(name, annotation, why));
    }
  }
  const collation = annotations.find((a) => a.name === "db.column.collate")?.args[0]?.text;
  if (collation && collation !== "binary") {
    return error(ownerFieldMessage.collate(name, collation));
  }
  // (the action of a key sets every field of it, whichever carries the annotation)
  const key = fkGroup(field, getAnnotationAlias(field, "db.rel.FK"), getTypeFields(owner, doc));
  for (const [id, prop] of key) {
    const given = overridden.get(id)?.annotations ?? effectiveAnnotations(prop, doc);
    for (const { name: annotation, args: values } of given) {
      const action = values[0]?.text;
      if (!OWNER_ACTION_ANNOTATIONS.some((a) => a === annotation) || !action) continue;
      if (OWNER_CHANGING_ACTIONS.has(action)) {
        return error(ownerFieldMessage.moves(name, annotation, action));
      }
    }
  }
  if (field.token("optional") || isNullableUnion(field.getDefinition(), doc)) {
    return error(ownerFieldMessage.optional(name));
  }
  return isOwnerValued(field, doc) ? [] : error(ownerFieldMessage.type(name));
}

/** What a table with `@db.http.offline` lacks, or holds and must not. */
function offlineProblems(token: Token, args: Token[], doc: AtscriptDoc): TMessages {
  const owner = annotationTarget(token, doc);
  const out = [] as TMessages;
  if (!isInterface(owner)) return out;
  if (args[0]?.text === "all") {
    const fields = [...(getTypeFields(owner, doc)?.values() ?? [])];
    if (!fields.some((field) => effectiveAnnotationNames(field, doc).has("meta.id"))) {
      const message =
        "@db.http.offline 'all' needs a primary key: put @meta.id on the field that identifies a row, or leave 'all' out";
      out.push({ message, severity: 1, range: token.range });
    }
  }
  const encrypted = findStoredField(owner, doc, (field, path) =>
    effectiveAnnotationNames(field, doc).has("db.encrypted") || viewFieldSeals(field, doc).encrypted
      ? path
      : undefined,
  );
  if (encrypted) {
    const message =
      `@db.http.offline would keep "${encrypted}" on the device in plain text, and it is @db.encrypted — ` +
      "leave the annotation out, or keep the field in a table of its own";
    out.push({ message, severity: 1, range: token.range });
  }
  return out;
}

/** The `@db.index.unique` groups of an interface's fields, inherited ones included, in order. */
function collectUniqueIndexGroups(owner: SemanticNode | undefined, doc: AtscriptDoc): string[] {
  const fields = isInterface(owner) ? getTypeFields(owner, doc) : undefined;
  if (!fields) {
    return [];
  }

  const groups: string[] = [];
  const seen = new Set<string>();
  for (const [propName, prop] of fields) {
    const annotations = prop.annotations?.filter((ann) => ann.name === "db.index.unique") ?? [];
    for (const ann of annotations) {
      const groupName = ann.args[0]?.text ?? propName;
      if (!seen.has(groupName)) {
        seen.add(groupName);
        groups.push(groupName);
      }
    }
  }
  return groups;
}

function tableCapability(capability: "filterable" | "sortable"): AnnotationSpec {
  const example =
    capability === "filterable"
      ? [
          "  @db.column.filterable",
          "  email: string",
          "  // other fields not filterable via the controller",
        ]
      : [
          "  @db.column.sortable",
          "  createdAt: number.timestamp",
          "  // other fields not sortable via the controller",
        ];
  const verb = capability === "filterable" ? "filter" : "sort";
  return new AnnotationSpec({
    description: annotationExample(
      `Controls ${verb}-gating on the readable controller's \`/query\` and \`/pages\` endpoints.\n\n` +
        `- **\`'auto'\`** (default when the annotation is absent) — every column the adapter can ` +
        `${verb} is ${capability} (JSON / array columns are never sortable, and not filterable on ` +
        "SQL adapters).\n" +
        `- **\`'manual'\`** — only fields annotated \`@db.column.${capability}\` are ${capability}; ` +
        "  all others are rejected with HTTP 400.\n\n" +
        "`/meta.fields[*]." +
        capability +
        "` advertises exactly what the gate accepts in either mode. The policy applies to " +
        (capability === "filterable"
          ? "filters only — `$groupBy`, `$having` keys and aggregate fields use the adapter's physical capability.\n\n"
          : "`$sort` only.\n\n") +
        `Writing the annotation explicitly as \`@db.table.${capability} 'auto'\` has the same ` +
        "runtime effect as omitting it; use it to document intent.",
      '@db.table "users"',
      `@db.table.${capability} "manual"`,
      "export interface User {",
      ...example,
      "}",
    ),
    nodeType: ["interface"],
    passedWhenReferred: false,
    multiple: false,
    argument: {
      optional: true,
      name: "mode",
      type: "string",
      description: `${verb[0]!.toUpperCase()}${verb.slice(1)}-gating mode: 'auto' (default) or 'manual'.`,
      values: ["auto", "manual"],
    },
    validate(token, _args, doc) {
      const errors = [] as TMessages;
      const owner = annotationTarget(token, doc);
      if (owner && owner.countAnnotations("db.table") === 0) {
        errors.push({
          message: `@db.table.${capability} requires @db.table on the same interface`,
          severity: 1,
          range: token.range,
        });
      }
      return errors;
    },
  });
}
