---
description: "Correct the stored rows after a rule in the model became stricter, with rewriteRowsStep(), and only when the rule changes."
---

# Bring Stored Rows in Line

If you make a rule stricter, sync does not look at the rows. Here a chat may keep 20 messages, and it was 50 before:

```atscript
// src/chat.as
@db.table 'chats'
export interface Chat {
    @meta.id
    id: number

    @expect.maxLength 20
    messages: string[]
}
```

You can still read a chat with 50 messages. But the next update that sends the list back is refused: `messages: Expected maximum length of 20 items, got 50 items`. `rewriteRowsStep()` makes a [data step](./data-steps) that corrects all rows:

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { rewriteRowsStep, syncSchema } from "@atscript/db/sync";
import { Chat } from "./chat.as.js";

const db = createAdapter("./shop.db");

// The list holds all your models: a table that is missing in it is deleted.
const result = await syncSchema(db, [Chat], {
  dataSteps: [
    rewriteRowsStep(Chat, {
      field: "messages",
      map: (messages: string[]) => messages.slice(-20),
    }),
  ],
});
```

```text
rewrote 1 of 2 rows
```

This is the note in `result.dataSteps.notes`. `map` gets each value and returns the one to store. Rows that it does not change are not written.

## When it runs again {#again}

The `id` of the step contains a short code of the rules, such as `rewrite:chats.messages@e38026bf`. **If you change the rules again, the step runs again** at the next sync. The code covers the type, whether the field is optional, `@expect.*`, `@meta.required`, `@normalize.*` and `@db.json`. Labels and other annotations have no effect.

If you change only `map`, nothing happens. To run it again, set `id`, the part before the `@`: `id: "chats-2"`.

::: danger `map` must be safe to repeat
Applied to its own result, `map` must return the same. `messages.slice(-20)` does. `(price) => price * 100` does not: each run multiplies again. Write a condition, or calculate from another field.
:::

## Options

| Option             | Meaning                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------- |
| `field`            | the field, also inside an object: `"address.city"`. Not the primary key, and not a relation |
| `map`              | `(value, row) => value`. If it returns `undefined`, the row stays as it is                  |
| `id`               | the beginning of the `id`                                                                   |
| `batchSize`        | how many rows are read at once. Default `500`                                               |
| `phase`, `onError` | as in every [data step](./data-steps)                                                       |

**Without `field`**, `map` gets the whole row and returns it with your changes. A field that you leave out stays as it is, `null` empties it, and the primary key never changes. The step then runs again whenever a field is added or removed, or the rules of any field change.

Each changed row is checked against the model. If one still breaks a rule, the step fails and its writes are undone. Fields that [only an insert may set](/api/write-lifecycle) are written too, and so is the [owner of a row](/api/row-owner#adopt).

If a row is deleted or gets another key while the step runs, the step fails too. The next sync runs it again.

## Next steps

- [Change Data Once](./data-steps)
- [Validate Rows](/api/validation)
