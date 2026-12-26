---
description: For your own adapter - keep the version that a remote store gives out, such as an ETag, in a text field and use it with $cas.
---

# Versions Issued by the Store

Some stores have a version of their own for each record, for example an HTTP service with an `ETag`. If you write [an adapter](/adapters/creating-adapters) for such a store, the version field can hold this value:

```atscript
// src/ticket.as
@db.table 'tickets'
export interface Ticket {
    @meta.id
    id: number

    title: string

    @db.column.version
    @db.column.version.token
    etag: string
}
```

```ts
const ticket = await tickets.findById(1); // { id: 1, title: "Broken pot", etag: 'W/"7"' }

const { matchedCount } = await tickets.updateOne({
  id: 1,
  title: "Solved",
  $cas: { etag: ticket!.etag },
});
```

You use it like a [counted version](/api/versioning): `$cas` in `updateOne`, `replaceOne` and `bulkUpdate`, `withOptimisticRetry`, and the [409 over HTTP](/http/concurrency). `matchedCount: 0` means that the token is old or the row is gone.

::: warning Not for the databases of this documentation
SQLite, PostgreSQL, MySQL, SQL Server, MongoDB and the memory adapter do not give out such versions. A table with a token refuses every call there. Your adapter must declare [`supportsVersionTokens()`](/adapters/creating/versions#version-tokens).
:::

## What is different from a counter

- **The store sets the value.** It must give out a new one with every write that it accepts. An insert leaves the field out.
- **A token is a text that is only compared.** `$cas` takes a text that is not empty, and nothing else.
- **A write does not answer the new token.** Read the row again.
- **No [touch](/api/version-touch).** A patch without a change, and `touchMany`, are refused with `NOT_SUPPORTED`.
- **No [exempt fields](/api/version-exempt)** and no default for the field. The compiler refuses both.
- **A delete cannot check the token.** What happens with a delete, or with a write without `$cas`, is up to the adapter.

## Next steps

- [Row Versions](/api/versioning)
- [Write an Adapter](/adapters/creating-adapters)
