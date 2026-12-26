---
description: "How changes of nested objects and lists reach an adapter, when to apply a patch natively, and what nativePatch, nativePatchMany and nativePatchBatch must do."
---

# Patches

An update can [change a part of an object](/api/update-patch) or [single items of a list](/api/array-patches). You need no code for this: the table turns the patch into columns and values that your `updateOne` can set. If your database can change a stored document itself, you can take over the whole patch.

## Without native patches {#without-native-patches}

This is the default. Your adapter gets plain values:

| Patch                                      | What `updateOne` gets                           |
| ------------------------------------------ | ----------------------------------------------- |
| `address: { city: "Oslo" }`                | `{ address__city: "Oslo", address__zip: null }` |
| the same with `@db.patch.strategy 'merge'` | `{ address__city: "Oslo" }`                     |
| `total: { $inc: 1 }`                       | `{}`, and `ops` is `{ inc: { total: 1 } }`      |
| `tags: { $insert: ["gift"] }`              | `{ tags: ["new", "gift"] }`, the complete list  |

If your adapter [stores objects](./values#nested-objects), a replaced object arrives whole, as `{ address: { city: "Oslo" } }`. Parts of an object arrive with a path as the key: `{ "stats.views": 5 }`, in `ops` too. Your `updateOne` and `updateMany` must change such a path inside the stored object.

For a list, the table reads the row, changes the list, and writes it back, in one [transaction](./transactions):

1. `findOne` with the filter. If you [support locks](./transactions#locking-reads), it carries `lock: { mode: "update", wait: "block" }`.
2. `updateOne` with the new list.

::: warning The new list is not JSON text
In step 2, the list is a real array, also if your adapter gets lists as JSON text otherwise. Convert it where you bind the values, as `toSqlValue` does.
:::

`updateMany` with a list operator reads the keys of all matching rows, then the lists, and calls your `updateMany` once per row, with the primary key as the filter.

**`$inc`, `$dec` and `$mul` on a field with [limits](/api/patch-rules#limits)**, such as `@expect.max 40`, go to your `updateMany` for one row too. The filter then holds the key, the expected version, and the range that the stored value must be in. Your statement must apply this filter to each row in the moment it writes the row. If it matches nothing, the table reads the row with `findOne`, to tell a missing row from a refused one. With native patches, `nativePatch` gets such a filter.

## Native patches {#native-patch}

If your database changes lists and objects inside a document, one statement is enough. Return `true` from `supportsNativePatch()` and write `nativePatch`:

```ts
nativePatch(filter, patch, ops, expectedVersion, opts): Promise<TDbUpdateResult>;
```

For `updateOne({ id: 1, tags: { $insert: ["b"], $remove: ["a"] }, total: { $inc: 1 }, $cas: { version: 4 } })` it gets:

```ts
filter; // { id: 1 }
patch; // { tags: { $insert: ["b"], $remove: ["a"] } }
ops; // { inc: { total: 1 } }
expectedVersion; // 4
```

::: warning Only together with nested objects
Use it only if `supportsNestedObjects()` is `true` as well. With one column per field, the list operators would reach you as JSON text.
:::

From then on `updateOne` of your adapter is not called any more: every patch of one row goes to `nativePatch`, a simple one too. The [version](./versions) rules are the same as for `updateOne`.

The result must be the same as without native patches. An app must be able to change the database without its patches changing their meaning:

- **Lists:** the operators have a [fixed order](/api/array-patches#combine), and find items by their key fields.
- **Objects:** replace an object, and set the optional fields that the patch leaves out to `null`. Merge it only if its path is in `mergeStrategyPaths(type)`.
- **Write-only fields** stay when the patch leaves them out. `writeOnlyPaths(type)` lists them.
- **Numbers inside an object:** `$inc`, `$dec` and `$mul` stay in `patch`, as in `{ stats: { views: { $inc: 1 } } }`. Only those of the top level are in `ops`.

Both functions come from `@atscript/db/validator`, and take `this._table.type`. `storedObjectType(type)` from `@atscript/db` returns the object behind a field that can also be `null`.

## Many rows at once {#native-patch-many}

Two more methods save round trips. Both are optional, and are used only with native patches.

**`nativePatchMany(filter, patch, ops, opts)`** changes all matching rows. The table calls it for an `updateMany` that has a list operator or changes a part of an object. All others still go to `updateMany`. Without this method, the table reads the keys and calls `nativePatch` once per row, in one transaction.

- Every row must end as `nativePatch` would leave it.
- There is no expected version. Raise the version of each row, unless `opts.keepVersion` is set.
- `opts.limit` never arrives: the table picks the rows first, and puts their keys into the filter.

<a id="native-patch-batch"></a>**`nativePatchBatch(items)`** carries out several patches of different rows, from `bulkUpdate`. Each item has the arguments of `nativePatch`: `{ filter, patch, ops, expectedVersion, opts }`. Without this method, the table calls `nativePatch` for each.

- Keep the order of the items. A later one sees what an earlier one wrote.
- Compare the version for each item by itself. An old one matches nothing, and the next item goes on.
- Stop at the first error and throw it.

Both return the counts of all rows together.

## Next steps

- [Keys, Types and Values](./values#nested-objects)
- [Transactions and Locks](./transactions)
