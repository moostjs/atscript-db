---
description: A new controller is open to everybody. How to decide who may read and write what, and what clients may ask about related rows and totals.
---

# Permissions

A new controller serves every request of everybody who can reach the server. You decide at three levels:

| Question                          | Where you answer it                                                                                                      |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Who may send this request at all? | `prepareRequest()`, below                                                                                                |
| Which rows may they reach?        | `transformFilter()` for reads, deletes and actions, `guardWrite()` for `PATCH` and `PUT`: see [Limit Rows](./row-access) |
| Which fields may they see?        | `hasField()` and `transformProjection()`: see [Hide Fields](./field-access)                                              |

If your app has roles, [Aooth](https://aooth.moost.org/moost/db-controllers) answers all three from one set of rules, and you write none of these methods.

## Decide per request

`prepareRequest()` runs before anything else. Throw to refuse:

```ts
import { AsDbController, TableController, type TDbRequestContext } from "@atscript/moost-db";
import { HttpError } from "@moostjs/event-http";
import { currentUser } from "./auth"; // your own: reads the session or the token
import { Order } from "./shop.as";

const READS = new Set(["query", "pages", "geo", "one", "meta", "metaForm", "availableActions"]);

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  protected async prepareRequest(ctx: TDbRequestContext) {
    const user = await currentUser();
    if (!user) throw new HttpError(401, "Please sign in");
    if (!READS.has(ctx.endpoint) && !user.staff) throw new HttpError(403, "Staff only");
  }
}
```

The other names are `insert`, `update`, `replace`, `remove`, `action` and `delegatedAction`. A route that you add to the controller yourself does not run it: how to call it there, and everything else about this method, is in [Decide per Request](./request-policy). The [guards of Moost](https://moost.org/webapp/guards) work here too.

::: danger A filter on reads does not protect `PATCH` and `PUT`
`transformFilter()` hides the orders of other customers from reads and deletes. But a `PATCH` still changes any row whose key the client knows. Check the stored row in `guardWrite()`. It does not limit rows that come with `$with` or through another controller either. The table in [Limit Rows](./row-access#row-scope) shows which method covers which request.
:::

## `/meta` protects nothing

[`/meta`](./meta) tells an interface which buttons and fields to show. A client can send the request anyway. So refuse the request first, and then remove the button with [`applyMetaOverlay()`](./meta-hooks). It also works the other way round: a field that `hasField()` hides from requests is still in `/meta` until your overlay removes it.

## Limit the size {#limit-the-size}

Without `$limit`, `/query` answers with at most 1,000 rows, and a client may ask for more. This sets a limit of 200 for `/query` and `/pages`:

```ts
import { AsDbController, TableController, type TDbControlsType } from "@atscript/moost-db";
import { Order } from "./shop.as";

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  protected override validateControls(controls: Record<string, unknown>, type: TDbControlsType) {
    if (type === "query") controls.$limit ??= 200;
    if (Number(controls.$limit) > 200 || Number(controls.$size) > 200) {
      return "At most 200 rows per request";
    }
    return super.validateControls(controls, type);
  }
}
```

The text that you return becomes a [`400`](./errors#own-refusals). Totals have no default limit, but this one counts for them too. Rows that come with `$with` have a `$limit` of their own in each entry of `controls.$with`.

## Questions about related rows {#relational-predicates}

`/orders/query?customer=$some(name=Ada)` returns orders, but it also tells something about customers. So a filter with [`$some` or `$none`](./query-syntax#relational-predicates) is accepted only when

- the relation has [`@db.rel.filterable`](/relations/navigation#db-rel-filterable) in the model,
- the caller may see the relation and each field in the filter,
- the field may be filtered in the related table: not write-only, not encrypted.

In other words: the filter tells nothing that the same filter in `$with` would not show.

| Refused because                                                                      | Code                                              |
| ------------------------------------------------------------------------------------ | ------------------------------------------------- |
| the relation or the field is hidden, or does not exist                               | `UNKNOWN_FIELD`                                   |
| the relation has no `@db.rel.filterable`, or its table is not available              | `RELATION_NOT_FILTERABLE`                         |
| it is no relation                                                                    | `NOT_A_RELATION`                                  |
| a dotted name such as `customer.name`                                                | `NAVIGATION_PATH`                                 |
| the field may not be filtered                                                        | the code of the field, such as `FIELD_WRITE_ONLY` |
| more than 3 levels, or more than 8 of them in one request, those in `$with` included | `INVALID_QUERY`                                   |
| the database adapter cannot do it                                                    | `REL_FILTER_NOT_SUPPORTED`                        |

::: warning Rows need a rule of their own
When a caller may see only some of the related rows, `$some` and `$none` still look at all of them. Add your rule in [`transformRelationFilter()`](./row-access), so that `$none` means "none that you can see".
:::

A filter that your own code adds, for example in `transformFilter()`, is not checked and not counted: it may use any relation.

## Totals {#aggregates}

[Totals](./aggregates) can tell something about rows, too. They are checked like a normal read:

- Every field in a total, in a group and in a condition, such as `sum(price|status=shipped)`, must be visible and usable. A hidden field answers `UNKNOWN_FIELD`.
- Row rules from `transformFilter()` apply before anything is counted.
- [Totals of totals](/api/two-level-aggregates) are checked at both levels. To switch them off, override `nestedAggregates()`:

```ts
protected override nestedAggregates(): boolean {
  return false; // the answer is now a 400 with AGG_NESTED_NOT_SUPPORTED
}
```

You can also decide per request there. Then remove `nestedAggregates` from `/meta` in your overlay as well. `/pages` and value-help controllers have no totals at all.

## Actions

- An [action](./actions) runs through `prepareRequest()` with `ctx.endpoint` set to `action` and its name in `ctx.action`.
- For a row or several rows, it reaches only rows that the caller may read. [`actionRowScope()`](./action-access) narrows that further per action.
- Not listing an action in `/meta` does not stop its request.
- "Run on all matching rows" is resolved as a read, with the rules for reads: see [Query Targets](./query-targets).

## Next steps

- [Limit Rows](./row-access), with the table of methods and requests
- [Hide Fields](./field-access)
- [Check and Change Writes](./write-hooks)
