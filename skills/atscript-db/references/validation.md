# validation

Every write validates its rows with the `@expect.*` rules and the shape of the model before the database is touched → `ValidatorError` (HTTP 400), nothing written.

## Validator modes at a glance

| Write                                            | Mode      | What must be there                                                                                |
| ------------------------------------------------ | --------- | ------------------------------------------------------------------------------------------------- |
| `insertOne/Many`, `POST`                         | `insert`  | required fields without a default; generated keys and versions may be missing at any depth        |
| `replaceOne`, `bulkReplace`, `PUT`               | `replace` | required fields without a default, the primary key                                                |
| `updateOne`, `bulkUpdate`, `updateMany`, `PATCH` | `patch`   | nothing; sent fields must be right, nested objects complete unless `merge` ([patch.md](patch.md)) |

- Unknown field → `nick: Unexpected property`. `@expect.unknownProps 'strip'` above the table drops them; `'ignore'` only on a `@db.json` object (above a table, or on an object stored as columns: refused in the editor and when the table is opened). An error lists at most ten problems. Paths: `address.city`, `items.0.qty`, `[1].email` (second row).
- Relations: a list must be an array in insert / replace (`TYPE_ARRAY`), operators in a patch (`NAV_PATCH_PLAIN_VALUE`). Foreign keys to missing rows are found by the write (`FK_VIOLATION`), not by the validator.
- Vectors must have the declared length (`VECTOR_LENGTH`); operators on whole-number fields take whole numbers (`FIELD_OP_NOT_INTEGER`).
- The result of `$inc` / `$dec` / `$mul` is checked by the write, on the stored row ([patch.md](patch.md#field-ops)); `validateRows` cannot check it. A new rule does not check stored rows: they fail at the next write that carries the value ([schema-sync.md § One-time data steps](schema-sync.md#one-time-data-steps)).

## Version column

The version field is refused in a write (`VERSION_COLUMN_WRITE`), and may be missing in inserts and replaces. Over HTTP it is lifted to `$cas` first → [versioning.md](versioning.md).

## Validate without writing

- `table.validateRows(rows, mode, { fk })` checks as the write would → [crud.md](crud.md#validate-without-writing--validaterows).
- `table.getValidator("insert" | "bulkUpdate" | "bulkReplace")`: the validator of a write; no defaults, no normalization. An unknown name does not throw.

## Normalization: `@normalize.*`

`@normalize.trim` / `.lowercase` / `.uppercase`: every write stores the changed value. Order: defaults → normalize → validate, on all write paths, related rows, items and keys of list operators, literal defaults. The caller's object stays as it is. Values that a write guard sets are checked, not normalized.

| Changed like the stored value                                                         | Compared as written                                          |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `=`, `$eq`, `$ne`, `$in`, `$nin`; ids (`findById`, `deleteOne`, `updateOne` key, URL) | `$regex`, ranges, `$search`, `$having`, conditions of totals |

**Adding the annotation changes no stored row**: old values that are not normalized are not found any more. Rewrite them in a data step of the same sync (values that become equal → `CONFLICT`). If the primary key itself has it, write through `space.getAdapter(T)` with `normalizeWritePayload(T, row, "replace")` and rewrite the foreign keys too.

`table.normalizePayload(rows, mode)` = the result without writing.

## In the browser and in your own code

```ts
import {
  normalizeWritePayload,
  dbValidatorOptions,
  isServerStampedOnUpdate,
  isDefaultedOnInsert,
  writableIn,
} from "@atscript/db/validator"; // browser-safe

const validator = await client.getValidator(); // built from /meta, same rules as the server
validator.validate(validator.normalize(payload, "insert"), "insert");
```

- The client's write methods normalize, validate and send the normalized data; `validate()` alone does not normalize. → [db-client.md](db-client.md)
- `isServerStampedOnUpdate(metadata)` (`@db.onUpdate.*`), `isDefaultedOnInsert(metadata)`, `writableIn(metadata, "insert" | "update")`: what a form should offer. Use them instead of matching annotation keys.
- Server without a table: `buildDbValidator(Type, "insert", plugins?)` from `@atscript/db`; `createDbValidatorPlugin()` for an own validator.
- Adapter: `getValidatorPlugins()` returns plugins that run before the built-in one → [creating-adapters.md](creating-adapters.md).

Error entries carry `path`, `message`, `code`, `params` (custom text of an annotation: `custom: true`). Codes and translations → [i18n.md](i18n.md). Over HTTP the body is `{ statusCode: 400, message, code?, errors }`; `message` = path and text of the first error.

Docs: https://db.atscript.dev/api/validation , https://db.atscript.dev/api/normalization
