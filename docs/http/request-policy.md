---
description: prepareRequest runs before every request of a controller. Refuse the request there, or load the rights of the user for the other hooks.
---

# Decide per Request

`prepareRequest()` runs once at the start of each request, before the server looks at the filter, the body or a row. Use it to refuse a request, or to load the rights of the user:

```ts
import { AsDbController, TableController, type TDbRequestContext } from "@atscript/moost-db";
import { HttpError } from "@moostjs/event-http";
import { currentUser } from "./auth"; // your own: reads the session or the token
import { Order } from "./shop.as";

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  protected async prepareRequest(ctx: TDbRequestContext) {
    const user = await currentUser();
    if (!user) throw new HttpError(401, "Please sign in");
    if (ctx.endpoint === "remove" && !user.staff) throw new HttpError(403, "Staff only");
  }
}
```

Throw to refuse. The error is the answer, and nothing else runs. What the method returns is ignored.

## One policy for all tables {#base-class}

Put the method into a class of your own, and let your controllers extend it:

```ts
// src/policy.controller.ts
import { AsDbController, type TDbRequestContext } from "@atscript/moost-db";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import { HttpError } from "@moostjs/event-http";
import { Inherit } from "moost";
import { currentUser } from "./auth";

@Inherit()
export class PolicyController<T extends TAtscriptAnnotatedType> extends AsDbController<T> {
  protected async prepareRequest(ctx: TDbRequestContext) {
    const user = await currentUser();
    if (!user) throw new HttpError(401, "Please sign in");
    if (ctx.endpoint === "remove" && !user.staff) throw new HttpError(403, "Staff only");
  }
}
```

```ts
// src/orders.controller.ts
import { TableController } from "@atscript/moost-db";
import { PolicyController } from "./policy.controller";
import { Order } from "./shop.as";

@TableController(Order)
export class OrdersController extends PolicyController<typeof Order> {}
```

::: warning The class in the middle needs `@Inherit()`
Without it the app stops at the start: `Cannot read properties of undefined (reading 'getLogger')`. If `OrdersController` has a constructor of its own, the app starts, but every request to `/orders` is a `404`. Put `@Inherit()` on every class between `AsDbController` and your table controllers. `@TableController` and `@ReadableController` include it. See [Subclassing](https://moost.org/moost/subclassing#controller-inheritance) of Moost.
:::

For views, write the same class with `AsDbReadableController`.

## Which request it is

| `ctx.endpoint`                          | Request                                                                                 |
| --------------------------------------- | --------------------------------------------------------------------------------------- |
| `query`, `pages`, `geo`, `one`          | the reads; `one` is both forms of `/one`                                                |
| `insert`, `update`, `replace`, `remove` | `POST`, `PATCH`, `PUT`, `DELETE`                                                        |
| `meta`, `metaForm`                      | `/meta`, and the [form of an action](./action-forms#form-schema)                        |
| `action`                                | an [action](./actions). `ctx.action` is its name                                        |
| `availableActions`                      | [`/meta/actions`](./action-availability#available-actions): which actions a row allows  |
| `delegatedAction`                       | "all matching rows" for an [action on a view](./view-actions). `ctx.action` is its name |

A read tells you more:

| Key                      | On                      | What it is                                                                                                                         |
| ------------------------ | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.controls`           | reads                   | the settings of the URL: `$limit`, `$with`, `$select`. You may change them; what you leave is checked and used                     |
| `ctx.filter`             | `query`, `pages`, `geo` | a frozen copy of the filter of the client. Your own row rules are not in it                                                        |
| `ctx.hasRelationFilters` | reads                   | `true` when the filter has a [`$some` or `$none`](./query-syntax#relational-predicates). Ask this first, because it copies nothing |
| `ctx.onConflict`         | `insert`                | `"ignore"` for [`$onConflict=ignore`](./crud#post-insert-ignore)                                                                   |

::: warning Decide by `ctx.endpoint`, not by the route
With [`returnRepresentation()`](./crud#post-insert-representation) an insert runs the method a second time, with `endpoint: "one"`, because it also reads the row. A rule that looks at the route or at the HTTP method sees an insert both times, and shows the row to somebody who may not read.
:::

## Load the rights for the other hooks

Some hooks cannot wait, for example [`hasField()`](./field-access). Load what they need here, and keep it for this request with [`key()` and `current()`](https://wooks.moost.org/wooks/advanced/wooks-context#slots) of Moost:

```ts
import { AsDbController, TableController } from "@atscript/moost-db";
import { current, key } from "moost";
import { currentUser } from "./auth";
import { hiddenFieldsOf } from "./rights"; // your own: asks the database
import { Order } from "./shop.as";

const hiddenFields = key<ReadonlySet<string>>("shop.hiddenFields");

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  protected async prepareRequest() {
    current().set(hiddenFields, await hiddenFieldsOf(await currentUser()));
  }

  protected override hasField(path: string) {
    return super.hasField(path) && !current().get(hiddenFields).has(path);
  }
}
```

Do not keep it in a field of the class: the controller is one object for all requests. The complete controller is in [Hide Fields](./field-access).

## Your own routes {#own-routes}

A route that you add yourself does not run `prepareRequest()`. Call `parseRequest()` with the name of a request that needs the same right, and apply your row rules:

```ts
@Get("stats")
async stats() {
  await this.parseRequest("query"); // runs prepareRequest({ endpoint: "query" })
  const mine = await this.transformFilter({});
  return {
    open: await this.table.count({ filter: { $and: [mine, { status: "new" }] } }),
    all: await this.table.count({ filter: mine }),
  };
}
```

With the URL as second argument, `await this.parseRequest("query", url)` also gives you `{ parsed, controls }`: the filter and the settings of the client. They are not checked yet.

## Together with guards {#getdbendpoint}

[Guards of Moost](https://moost.org/webapp/guards) run first, then [`rowOwner()`](/api/row-owner#http), then `prepareRequest()`, then everything else.

A guard that refuses every method it has no rule for also stops `/meta/actions` and `/delegated-actions`, which only `prepareRequest()` can judge. `getDbEndpoint()` recognizes them:

```ts
import { getDbEndpoint } from "@atscript/moost-db";

// in your guard: `controller` is the class or the object, `method` the name of the method
if (getDbEndpoint(controller, method)) return; // prepareRequest() decides
```

It returns the name for `ctx.endpoint`, and `undefined` for all other methods.

## Answer like the server {#dberrortohttp}

A permission layer should not tell more than "there is no such thing". Throw what the server itself would throw:

- `notFoundError()`, `unknownFieldError(path)` and `badRequest(…)`: see [Refuse a request yourself](./errors#own-refusals).
- `dbErrorToHttp(error)` turns any [`DbError`](/api/db-errors) into its answer, with status and codes:

```ts
import { DbError, geoIndexNotFoundMessage } from "@atscript/db";
import { dbErrorToHttp } from "@atscript/moost-db";

// this user may not use the geo index `name`: answer as if there were none
throw dbErrorToHttp(
  new DbError("GEO_INDEX_MISSING", [
    { path: name, message: geoIndexNotFoundMessage(this.readable.tableName, name) },
  ]),
);
```

- `validatorErrorToHttp(error)` does the same for a `ValidatorError`, and returns `undefined` for every other error.

With both you can answer outside a database controller, for example in a tool of an AI agent:

```ts
import { DbError } from "@atscript/db";
import { dbErrorToHttp, validatorErrorToHttp } from "@atscript/moost-db";

export function toHttpError(error: unknown) {
  return error instanceof DbError ? dbErrorToHttp(error) : validatorErrorToHttp(error);
}
```

Neither of them writes to the log. A `5xx` answer hides what the database said (as does the `409` of a [refusing trigger](./errors#rule-violation)), so log the original error in the interceptor that answers:

```ts
import { inspect } from "node:util";
import { defineErrorInterceptor, useLogger } from "moost";
import { toHttpError } from "./to-http-error"; // the function above

export const answerDbErrors = defineErrorInterceptor((error, reply) => {
  const http = toHttpError(error);
  if (!http) return;
  if (http.body.statusCode >= 500) useLogger("db").error(inspect(error)); // with its cause
  reply(http);
});
```

The original error is also the `cause` of the returned one. It is never sent to the client.

In a Moost controller of your own you need none of this: put [`@UseValidationErrorTransform()`](./errors#own-endpoints) on it.

## Next steps

- [Limit Rows](./row-access) and [Hide Fields](./field-access)
- [Permissions](./permissions): the overview
- [Aooth](https://aooth.moost.org/moost/db-controllers): roles and rules, so that you write none of this
