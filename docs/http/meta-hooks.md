---
description: Change what /meta tells about a table - remove fields and buttons per user, add your own data, choose the annotations, and keep the answer cacheable.
---

# Change What `/meta` Serves

[`/meta`](./meta) describes a table to user interfaces. By default everybody gets the same description. These hooks change it.

::: danger `/meta` protects nothing
They decide only what an interface shows. A client can send the request anyway. Refuse it first: see [Permissions](./permissions).
:::

## Per user: `applyMetaOverlay` {#applymetaoverlay}

Only the staff may delete orders and see their cost. Everybody else gets a `/meta` without both:

```ts
import type { TMetaResponse } from "@atscript/db";
import { AsDbController, stableMeta, TableController } from "@atscript/moost-db";
import { currentUser } from "./auth"; // your own: reads the session or the token
import { Order } from "./shop.as";

const forCustomers = new WeakMap<TMetaResponse, TMetaResponse>();

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  protected override async applyMetaOverlay(meta: TMetaResponse) {
    if ((await currentUser())?.staff) return meta;
    let reduced = forCustomers.get(meta);
    if (!reduced) {
      const { remove: _remove, ...crud } = meta.crud;
      const { cost: _cost, ...fields } = meta.fields;
      reduced = stableMeta({ ...meta, crud, fields, type: withoutField(meta.type, "cost") });
      forCustomers.set(meta, reduced);
    }
    return reduced;
  }
}

// the model without one field
function withoutField(model: TMetaResponse["type"], name: string): TMetaResponse["type"] {
  if (model.type.kind !== "object") return model;
  const { [name]: _, ...props } = model.type.props;
  return { ...model, type: { ...model.type, props } };
}
```

- **Return a copy, never change `meta`.** It is the same object for all requests, so a change would reach everybody. With `NODE_ENV` set to `development` or `test` such a change throws.
- `fields` tells a table what it can sort and filter. `type` is the model, with the labels: forms and tables are built from it. Remove a hidden field from both.
- `meta.actions` is the list of [actions](./actions). An action that you remove is also gone from [`$actions`](./action-availability).
- The [keys of `crud`](./meta#crud) are the requests.

### Keep the answer cacheable

The server sends an `ETag`, and answers `304` when nothing changed. That works only if you return the same object for the same user rights. So keep each variant, as above, and pass it through `stableMeta()`. Use `meta` as the key: when the server builds a new one, your variants are built again too.

A new object for every request is correct, but it is sent each time in full.

## List fewer requests or actions {#buildactions}

`buildCrud()` and `buildActions()` make the lists for everybody. They run once, not per request. An action that only a script calls should not become a button:

```ts
protected override buildActions() {
  return super.buildActions().filter((action) => action.name !== "reindex");
}
```

The action still works at its address. For a request that you [do not serve](./crud#serving-some-operations), remove its key in `buildCrud()`.

### Actions per user {#allowedactions}

By default, `$actions` asks `applyMetaOverlay()` which actions the user may run, for every read. If you know the answer without building the whole `/meta`, say so in `allowedActions()`. It may be `async`:

```ts
protected override allowedActions(names: readonly string[]) {
  return names.filter((name) => mayRun(name)); // your own rule
}
```

`names` are the actions for rows. `/meta` itself does not ask this method, so remove the action in `applyMetaOverlay()` as well.

## Refuse a form {#authorizeform}

`GET /meta/form/ShipForm` serves the [form of an action](./action-forms). Everybody can read it, also when the action is not listed for them. Refuse it when the caller may run none of the actions that use it:

```ts
protected override authorizeForm(_form: string, actions: readonly string[]) {
  return actions.some((name) => mayRun(name));
}
```

`false` gives the `404` of a form that does not exist.

## Add your own data {#meta}

Override `meta()` for something that is the same for everybody:

```ts
override async meta() {
  return { ...(await super.meta()), supportEmail: "shop@example.com" };
}
```

Here too, build a new object. This answer has no `ETag`.

## Annotations {#getserializeoptions}

`type` contains the annotations that a client needs: `@meta.*`, `@ui.*`, `@expect.*`, your own, and a part of `@db.*`. The names of tables and columns stay on the server. To keep more of them there, start from the default:

```ts
import { metaSerializeOptions } from "@atscript/db";
import type { TSerializeOptions } from "@atscript/typescript/utils";

protected override getSerializeOptions(): TSerializeOptions {
  const base = metaSerializeOptions();
  return {
    ...base,
    processAnnotation: (entry) =>
      entry.key.startsWith("shop.") ? undefined : base.processAnnotation!(entry),
  };
}
```

A controller with this method sends `/meta` without an `ETag`.

Do not remove the `db.*` keys that the default keeps. The [HTTP client](./client) checks a write with them before it is sent, and would then decide differently than the server.

To make the same `type` without a controller, call `serializeMetaType(type)` from `@atscript/db/meta`. It works in a browser too.

## Caching headers {#metahttpcaching}

```ts
protected override metaHttpCaching() {
  return { vary: ["Authorization", "Cookie", "X-Store"] };
}
```

| Option         | Default                       | Meaning                                                                                                                            |
| -------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `vary`         | `["Authorization", "Cookie"]` | the request headers that the answer depends on. **Name every header that tells who the caller is**, for example that of an API key |
| `cacheControl` | `"private, no-cache"`         | `"no-store"` when no browser may keep a copy. A `Cache-Control` that is already set stays                                          |

`return false as const` sends none of these headers and no `ETag`. The same rules hold for `/meta/form/…`. What a browser does with them is in [Caching](./meta#caching).

## Next steps

- [Read `/meta`](./meta): what an interface does with it
- [Hide Fields](./field-access)
- [Translations](./i18n#meta-translation)
