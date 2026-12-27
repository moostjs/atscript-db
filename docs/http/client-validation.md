---
outline: deep
description: The HTTP client checks a row with the rules of the model before it sends it - what is checked, how to check without sending, and how to use the rules in a form.
---

# Check Before Sending

`insert()`, `update()` and `replace()` check the row in the client first. It is the same check with the same texts as on the server, so a user sees a mistake at once:

```ts
import { ClientError } from "@atscript/db-client";

try {
  await orders.insert({ product: "Cup", quantity: 0, customerId: 1 });
} catch (error) {
  if (!(error instanceof ClientError)) throw error;
  error.errors; // [{ path: "quantity", code: "MIN", message: "Expected minimum 1, got 0", … }]
}
```

The error is a `ClientValidationError`. It looks like the `400` of the server, so one `catch` handles both. `preflight: true` tells you that nothing was sent.

The rules come from [`/meta`](./meta). The first write of a client loads it, which is one more request. So a user who may write must also be allowed to read `/meta`.

Only the server can know the rest: whether an email is taken, or whether the customer exists. It checks everything again.

## What happens to the row

1. [`@normalize.*`](/api/normalization) is applied: `" ADA@Example.com "` becomes `"ada@example.com"`. The changed values are sent.
2. All rules of the model are checked, also in nested objects, patch operators and related rows.

Your object is not changed.

**What the server fills may be missing**: fields with a default, the version, a foreign key that a parent row supplies, and everything that `/meta` marks as [read-only](./meta#read-only-fields). A field that you send although the server fills it is not an error. A missing foreign key is therefore noticed only by the server. The exact table is in the [`/meta` contract](./meta-contract#server-managed).

In `update()`, a nested object must be complete, unless the model [merges it](/api/update-patch#merge-strategy).

## Check without sending: `preflight()` {#preflight}

Sometimes a row must be right before you do something else. Here the customer is created only if the order has no mistake:

```ts
const draft = { product: "Teapot", quantity: 1 };

await orders.preflight(draft, "insert"); // throws like insert()
const { insertedId } = await customers.insert({ name: "Eve", email: "eve@example.com" });
await orders.insert({ ...draft, customerId: insertedId as number });
```

- The second parameter is `"insert"`, `"patch"` or `"replace"`: the rules of `insert()`, `update()` or `replace()`.
- It takes one row or a list, and returns what the write would send. If nothing had to be changed, that is your own object.
- You do not need it right before a write. The write does the same.

## Use the rules in a form {#validator}

`getValidator()` gives you the rules themselves:

```ts
const validator = await customers.getValidator();

const row = validator.normalize({ name: "Ada", email: " ADA@Example.com " }, "insert");
validator.validate(row, "insert"); // throws a ClientValidationError

const email = validator.flatMap.get("email");
email?.metadata.get("meta.label"); // the label, if the model has one
```

`flatMap` has all fields by their path, also `"address.city"`, and `navFields` the names of the relations. `validate()` does not normalize by itself.

Three functions say whether the user must or may fill a field. They take its `metadata`:

```ts
import { isDefaultedOnInsert, isServerStampedOnUpdate, writableIn } from "@atscript/db/validator";

const { metadata } = validator.flatMap.get("status")!;

isDefaultedOnInsert(metadata); // true: it has a default, a new row may leave it out
isServerStampedOnUpdate(metadata); // false: the server does not set it at each change
writableIn(metadata, "update"); // true: it may be changed after the insert
```

`mergeStrategyPaths(type)` from the same package lists the objects of which a patch may send a part. [Atscript UI](https://ui.atscript.dev/forms/optional-fields#fields-the-database-fills) builds complete forms from all this.

With a `/meta` that you loaded yourself, use `createClientValidator(meta)` from `@atscript/db-client/validator`.

## Fields that `/meta` does not show {#lenient-writes}

An unknown field is an error, which catches typing mistakes. But a server may hide a field from a user who may write it and not read it. Then the check would refuse a correct row. With `lenientWrites`, unknown fields go through, and the others are still checked:

```ts
const customers = new Client<typeof Customer>("/customers", { lenientWrites: true });
```

You do not need this for [write-only fields](./write-only): `/meta` lists them.

Fields that the server drops, because the model says [`@expect.unknownProps 'strip'`](/api/validation#purposes), pass the check too. The client sends them, and your object keeps them.

## Next steps

- [Validate Rows](/api/validation): the same check on the server
- [Errors](./errors): what the server can still refuse
- [Translations](./i18n#client-locale): these errors in the language of the user
