# view-actions (`@DbActionsFrom`: actions of a table on a view)

```ts
import { AsDbReadableController, DbActionsFrom, ReadableController } from "@atscript/moost-db";

@ReadableController(OrderListRow)
@DbActionsFrom(() => OrdersController) // the view has the order's key as a plain column: found by itself, under any name
@DbActionsFrom(() => LinesController, {
  idMap: { orderId: "order", productId: "product" }, // key field of the table → column of the view
  actions: ["close"], // default: all of its row and rows actions
})
export class OrderListController extends AsDbReadableController<typeof OrderListRow> {}
```

A [writable view](writable-views.md) does not need this: its controller has actions of its own.

| #   | Rule                                                                                                                                                                                                                                                                                                                 |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **The source controller decides who may run an action**: its guards, `prepareRequest`, row filter, `actionRowScope`, `disabled`. Put permissions there. For the lists of `/meta` and `$actions` its guards do NOT run, only `prepareRequest()` (401 / 403 → none of its actions).                                    |
| 2   | **Which rows of the view are readable the view's controller decides**: the source's row filter does not hide them.                                                                                                                                                                                                   |
| 3   | `idMap` names exactly the primary key or one unique index. Required on a controller without a view, or when the key is in the view twice or inside JSON. Give the view field that is the view's own key `@meta.id`.                                                                                                  |
| 4   | Actions for the whole table are never offered. An action name may exist only once on the view.                                                                                                                                                                                                                       |
| 5   | **Mistakes (wrong column, unknown action, source not registered) make the view's whole `/meta` a 500**, reason in the server log: request `/meta` in a test.                                                                                                                                                         |
| 6   | A row whose mapped column is `null` has none of the actions. When the view hides a mapped column, its actions disappear. Mapped columns are always in the answer.                                                                                                                                                    |
| 7   | The client sends the request to `value` (address at the source) with the source's key. [db-client](db-client.md) does it: `list.action("cancel", [{ id: 1 }])`; a UI uses `actionIdentifier(info, row)`.                                                                                                             |
| 8   | "All matching" ([query-targets.md](query-targets.md)) goes to the view at `queryTarget.url`: the view's read rules and count, each source row once, batches through the full pipeline of the source. Extra summary entries: skipped `"unmapped"` / `"stale"`, failed `"not run"`, `message` / `messages`, `aborted`. |
| 9   | In such a batch URL, query string, headers and cookies are those of the VIEW's request; headers, cookies and status set there are thrown away. **Never authorize by the URL in an action**; use the ids or the row filter.                                                                                           |
| 10  | `prepareRequest()` of the view sees `endpoint: "delegatedAction"` there.                                                                                                                                                                                                                                             |

`hasActionDelegations(ctor)` for permission layers. Docs: https://db.atscript.dev/http/view-actions
