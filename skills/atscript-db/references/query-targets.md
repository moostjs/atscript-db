# query-targets (run an action on every matching row; `resolveQuery`)

```ts
@Post("actions/cancel")
@DbAction<typeof Order, ["status"]>("cancel", { // both type arguments or none
  label: "Cancel",
  requiredFields: ["status"],
  disabled: perRow((order) => order.status === "shipped" && "Already shipped"),
  queryTarget: { maxRows: 5_000 }, // or true: maxRows 10_000, batchSize 500
})
async cancel(@DbActionTarget() target: TDbActionTarget<Order>) {
  for await (const { rows, ids } of target.batches()) {
    await this.table.bulkUpdate(rows.map(({ id }) => ({ id, status: "cancelled" as const })));
  }
  return target.summary(); // { matched, processed, skipped: [{ id, reason? }], failed: [{ id, reason, status?, code? }] }
}
```

Client: `countActionTarget(name, { filter, search, index, exclude })` → show the number → `actionOnQuery(name, { …, expectCount }, input?)` ([db-client.md](db-client.md)). Wire: `{ query: { q, exclude?, expectCount?, maxRows?, dryRun? }, input? }` in place of `{ ids }`.

| #   | Rule                                                                                                                                                                                                                                                                                                                                               |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Only for a `'rows'` action declared on a method.                                                                                                                                                                                                                                                                                                   |
| 2   | `q` = filter as in `/query` plus `$search` / `$index`. **Empty `q` = every row.** Any other setting or key, `ids` together with `query`, or an action without `queryTarget` → 400 `TARGET_INVALID`. A search that cannot run is refused, never "all rows".                                                                                         |
| 3   | Rows = match the query AND the caller may list them (a read: `prepareRequest` with `endpoint: "query"`, `hasField`, `transformFilter`) AND the action may run on them. Who may not read the list can act by id only. `queryTargetScope(action)` (default `transformFilter({})`) narrows or refuses.                                                |
| 4   | More rows than `maxRows` → 400 `TARGET_TOO_LARGE`; other count than `expectCount` → 409 `TARGET_CHANGED`; nothing ran.                                                                                                                                                                                                                             |
| 5   | Ids are collected at the start: later rows are not included; changed rows are skipped as `"stale"`. No match → the method does not run.                                                                                                                                                                                                            |
| 6   | `@DbActionTarget()`: batches, rows not allowed are always skipped; also takes a request with `ids`; not with `@DbActionID*` / `@DbActionRow*`; `batches()` once; `rows` hold the key + `requiredFields`. `@DbActionIDs()` / `@DbActionRows()`: all at once, at most `maxIds` (1,000), `onDisabledRows` decides; summary via `useDbActionTarget()`. |
| 7   | **No transaction over the batches**: open one per batch if a batch must be complete.                                                                                                                                                                                                                                                               |
| 8   | `target.fail(id, error)` reports a row and goes on; `reason` / `status` / `code` as that error would answer (a plain `Error`: 500). **Its text reaches the client**: pass a text of your own if it may hold internals.                                                                                                                             |
| 9   | A throw after the first batch answers 201 with `aborted`, the current batch and the rest in `failed`: clients must look at `aborted` and `failed`, not only at the status.                                                                                                                                                                         |

## `resolveQuery()`: the query of another controller

```ts
const input = (await useDbActionInput().load()) as { query?: TDbActionQueryTarget } | undefined;
if (!input?.query) throw new HttpError(400, "Which orders?"); // an empty q means every row
const { dryRun, ...query } = input.query; // dryRun is refused: handle it yourself
const orders = await useControllerContext().instantiate(OrdersController);
const rows = await orders.resolveQuery(query, { select: ["id"], scope: { status: "new" } });
```

- First argument: a query text or `{ q, exclude, expectCount, maxRows }`. Returns the key + `select`; the key even when hidden.
- `cap` default 1,000, more → `TARGET_TOO_LARGE`. `scope` is trusted: never field names from the client.
- Runs as a read of the current user: `prepareRequest`, `hasField`, `validateControls`, `transformFilter`. **Guards and interceptors of the `/query` route do not run**, nor `queryTargetScope`, `transformProjection`; route parameters of the other controller are missing → pass them in `scope`.
- Hidden, write-only, host-computed fields in `select` → 400. A view without a key: `select` must be sortable.
- Opens no transaction, joins an open one of the same `DbSpace`. Only inside an event. Not on value-help controllers.

Docs: https://db.atscript.dev/http/query-targets , https://db.atscript.dev/http/resolve-query
