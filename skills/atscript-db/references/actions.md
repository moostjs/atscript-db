# actions (`@DbAction`: buttons for a row, a selection, a table)

Use an action when a UI should offer it: it gets the button in `/meta`, checked ids, a rule, a form. A report or a call from another server → a plain route. Extra work on every save → write hooks ([moost-db.md](moost-db.md#hooks-override-on-subclass)).

```ts
import {
  AsDbController,
  DbAction,
  DbActionID,
  DbActionIDs,
  DbActionRow,
  DbRowActions,
  InputForm,
  perRow,
  TableController,
} from "@atscript/moost-db";
import { Post } from "@moostjs/event-http";
import { Order, ShipForm } from "./shop.as"; // never `import type`: the form is found by the parameter's type

@TableController(Order)
@DbRowActions({ edit: { label: "Edit", processor: "navigate", value: "/orders/$1/edit" } })
export class OrdersController extends AsDbController<typeof Order> {
  @Post("actions/ship")
  @DbAction<typeof Order, ["status"]>("ship", {
    // both type arguments or none
    label: "Ship",
    requiredFields: ["status"], // what the rule and @DbActionRow() read
    disabled: perRow((order) => order.status !== "new" && "Only a new order can be shipped"),
  })
  async ship(@DbActionID() id: { id: number }, @InputForm() input: ShipForm) {
    await this.table.updateOne({ ...id, status: "shipped", tracking: input.tracking }); // ...id, never id.id
    return { message: "The order is on its way" }; // a UI shows `message`
  }

  @Post("actions/cancel")
  @DbAction("cancel", {
    label: "Cancel",
    intent: "negative",
    promptText: ["Cancel order $1?", "Cancel $N orders?"],
  })
  async cancel(@DbActionIDs() ids: { id: number }[]) {
    await this.withTransaction(async () => {
      // an action opens none itself
      await this.table.bulkUpdate(ids.map((id) => ({ ...id, status: "cancelled" as const })));
    });
  }
}
```

## Requests

`POST` with JSON: `{ "ids": { "id": 1 } }` (row), `{ "ids": [{ "id": 1 }] }` (rows, always a list), `{ "ids": …, "input": { … } }`, no body for a table action without a form. A table action whose form is all optional still needs `{}`.

| #   | Rule                                                                                                                                                                                                           |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | An id is an object with exactly the fields of the primary key or of ONE unique index, names of the model, right types. Never a bare value. A unique index with a hidden or `@db.writeOnly` field names no row. |
| 2   | **A client may name the row by a unique field: then there is no `id.id`.** Pass the id on with `...id`.                                                                                                        |
| 3   | Without a rule, a row filter, `actionRowScope` or `@DbActionRow()` nothing loads the row: **a missing id reaches the method**. Look at `matchedCount`.                                                         |
| 4   | Status 201 (204 when nothing is returned). 400 `INVALID_QUERY` wrong ids; 404 `NOT_FOUND` for one row; 409 `ActionDisabledError` for a disabled row, and for a selection with a missing row.                   |
| 5   | At most `maxIds` (1,000) ids.                                                                                                                                                                                  |

## Level = the parameters

| Parameter                            | Level   | Gives                                         |
| ------------------------------------ | ------- | --------------------------------------------- |
| `@DbActionID()` / `@DbActionRow()`   | `row`   | checked id / loaded row (404 if missing)      |
| `@DbActionIDs()` / `@DbActionRows()` | `rows`  | lists, in the order of the ids                |
| `@DbActionTarget()`                  | `rows`  | batches: [query-targets.md](query-targets.md) |
| none                                 | `table` |                                               |

- `@DbActionRow()` has ONLY the key and `requiredFields`, without fields hidden from the caller: type it `Pick<Order, "id" | "status">`, or read the row with `this.table`.
- Not with `@Body()`: use `@InputForm()` or `useDbActionInput()`.
- In interceptors: `await useDbActionId().load()`, `useDbActionIds()`, `useDbActionRow()`, `useDbActionRows()`, `useDbActionInput()`; `useDbActionTarget().summary()` (selection: what was skipped and why).

## Options

`label` (required, or `@Label`), `description`, `icon`, `intent` (`positive`, `negative`, `warning`, `primary`, `secondary`), `order`, `default` (or `@DbActionDefault()`, one per level), `promptText` (text or `[one, many]`; `$1` key, `$N` number), `shortcut`, `requiredFields`, `disabled`, `onDisabledRows`, `maxIds`, `queryTarget`, `table` (plain controllers).

## Rule: `disabled` {#server-side-gate}

- Per row: `false` / `""` = allowed, `true` = not allowed, a text = not allowed with this reason. Without `perRow()` the function gets all rows and returns a list of the same length (else 500).
- Not async; reads only `requiredFields` (required with it), nested ones as `order["address.city"]`. Other tables or the user → `actionRowScope()`.
- A field hidden from the caller is `undefined`: refuse when a value is missing.
- **The source text and the reasons are public.** Clients must not run the text; they ask for `$actions`.
- Checked before the method, not in its transaction: when it matters repeat the condition in the write (`updateMany({ ...id, status: "new" }, …)`) or use a version.
- `onDisabledRows` for a selection: `"reject"` (default) refuses all with a 409, `"skip"` runs with the allowed rows (409 if none is left, also for `ids: []`).
- The 409 has `name: "ActionDisabledError"`, `action`, `id` / `ids`, `reason`, `reasons`. **Recognize it by `name`**: `code: "ACTION_DISABLED"` is there only when no row has a reason.

## Override in a subclass {#overrides}

```ts
@DbAction("ship", { label: "Send" }) // only what changes
override ship(...args: Parameters<OrdersBase["ship"]>) { return super.ship(...args); }
```

- The rest comes from the base: route, options, parameter decorators, form. The base needs `@Inherit()`.
- **One `disabled` counts, the last one given**: an own rule replaces that of the base, repeat its conditions if they should stay. `requiredFields` add up.
- Switch off: `queryTarget: false`, `disabled: perRow(() => false)`. `@Inherit(false)` on the method takes nothing from the base.

## Which rows {#row-scoping}

- The row filter of the controller (`transformOne`, by default `transformFilter`) counts for actions: a row outside is like a missing one.
- One action only: `actionRowScope(action, ctx)` returns a filter (`undefined` / `{}` = no limit); it may use hidden fields and `$some`. When it depends on the rows: `await ctx.loadRows(["field"])`, `ctx.ids`, `ctx.purpose` (`"execute"`, `"rows"`, `"available"`). No visible side effects in it: they would show which rows exist.
- Whole action: a guard on the method, or `prepareRequest(ctx)` with `ctx.endpoint === "action"` and `ctx.action`.
- Order: guards → `prepareRequest()` → row filter → ids checked, `resolveRowIds()` → `actionRowScope()` → `disabled` → interceptors, form → method.
- **Not covered**: `@DbActionID()` on a method without `@DbAction`; an action with `table` on a plain controller.

## Form: `@InputForm(Form?, validatorOptions?)` {#input-form}

- Checked before the method (400 with `errors`); unknown fields refused; missing `input` = `{}`. No pipe needed. One per action.
- Without an argument it needs `emitDecoratorMetadata` and a value import; `import type` stops the start. `@InputForm(ShipForm)` always works.
- `GET <controller>/meta/form/ShipForm` serves it to everybody who reaches the controller; limit with `authorizeForm()`.

## Buttons without a method

`@DbRowActions`, `@DbRowsActions`, `@DbTableActions` `({ name: entry })`, or `@DbActions` with `level` in each entry; with several the lowest comes first.

| `processor`  | `value`                      |                                                                   |
| ------------ | ---------------------------- | ----------------------------------------------------------------- |
| `"navigate"` | an address                   | `$1` = `preferredId`, encoded, joined with `/` (row actions only) |
| `"custom"`   | none                         | the UI raises an event with the name                              |
| `"backend"`  | whole path of a `POST` route | not checked that it exists                                        |

`inputForm: ShipForm` or `{ name, url }`. **`disabled` and `inputForm` here only describe the button**: the handler checks again with its own `@DbAction` rule and `@InputForm()`.

**A plain `@Controller()`** needs `table: orders` in `@DbAction` (else 500 `ACTION_TABLE_NOT_BOUND`) and `@UseValidationErrorTransform()` (else a wrong id is a 500). It has no `/meta`, `prepareRequest` or row filter; list the button where it belongs with `@DbRowActions` and `processor: "backend"`. Actions of a table on a view: [view-actions.md](view-actions.md).

## What a row allows: `$actions=true` {#row-availability}

| Row                        | Show the button             |
| -------------------------- | --------------------------- |
| name in `$actions`         | enabled                     |
| name in `$disabledReasons` | disabled, reason as tooltip |
| neither                    | not at all                  |

- `/query`, `/pages`, `/one`, `/geo`; row and rows actions. Client: `controls: { $actions: true }`.
- One row without reading it: `GET /meta/actions/:id` → `{ actions, disabledReasons? }` (`client.availableActions(id)`); missing or hidden row → `{ actions: [] }`. Never cache or share it.
- Follows `applyMetaOverlay()` / `allowedActions()` and `actionRowScope()`. `actionFieldVisible(action)` hides more fields from the rule of one action.
- Only a hint: everything is checked again when the action runs.

## Preferred row identifier {#preferred-row-identifier}

`preferredId` in `/meta` = the primary key, or the unique index named by `@db.table.preferredId.uniqueIndex 'by_slug'`; `[]` for a view without `@meta.id`. Every read returns these fields.

## Mistakes

**An action with a mistake is left out of `/meta`, with a `[moost-db actions]` line in the log at the first `/meta` (a missing route: at the start). Its route still runs, possibly without its rule.** Request `/meta` in a test.

Left out: no `@Post` route; no label; no / unknown `level` or `processor`; `disabled` without `requiredFields` or on a table action; one-row and several-row parameters mixed; id / row together with `@Body()`; `queryTarget` on a non-`rows` action; rule or `@DbActionRow()` on a plain controller without `table`; `value` missing (`navigate`, `backend`) or given (`custom`); `inputForm` on `navigate`; second action or form of the same name. On a value-help controller an action stops the start.

Types: `DbActionOpts`, `TDbActionInfo`, `TDbActionScopeContext`, `TDbActionDisabledVerdict`, `ActionDisabledErrorBody`. For own tools: `getAtscriptDbMate().read(Ctrl.prototype, "ship")?.atscript_db_action` (of an override: only its own options).

Client side: [db-client.md](db-client.md). Docs: https://db.atscript.dev/http/actions , https://db.atscript.dev/http/action-reference , https://db.atscript.dev/http/action-access
