---
outline: deep
description: All decorators and options of actions, their entry in /meta, functions for handlers and interceptors, warnings, and exported types.
---

# Action Reference

Everything here comes from `@atscript/moost-db`. How to use it starts at [Actions](./actions).

## Decorators of a method {#method-decorators}

| Decorator                  | Meaning                                                                     |
| -------------------------- | --------------------------------------------------------------------------- |
| `@DbAction(name, options)` | makes the method an action. It needs a `@Post()` route too                  |
| `@DbActionDefault()`       | the action that a double click on a row starts; the same as `default: true` |
| `@Label("…")` of `moost`   | the label, when `options.label` is missing                                  |

To let TypeScript check a rule, write the model and the fields: `@DbAction<typeof Order, ["status"]>(…)`. Without them any field name is accepted and the row is `any`.

## Decorators of a parameter {#dbactionid-dbactionids}

| Decorator                     | Gives                                                                  | Makes the action one for |
| ----------------------------- | ---------------------------------------------------------------------- | ------------------------ |
| `@DbActionID()`               | the checked id, an object                                              | one row                  |
| `@DbActionRow()`              | [the loaded row](./action-rules#row-injection); `404` if there is none | one row                  |
| `@DbActionIDs()`              | the checked ids, a list                                                | several rows             |
| `@DbActionRows()`             | the loaded rows, in the order of the ids                               | several rows             |
| `@DbActionTarget()`           | [the rows in batches](./query-targets#batches)                         | several rows             |
| `@InputForm(Form?, options?)` | [the checked form](./action-forms)                                     |                          |

With none of the first five, the action is for the table. Parameters for one row and for several rows cannot be mixed, nor `@DbActionTarget()` with the four others.

## Options {#options}

| Option           | Type                                                      | Default    | Meaning                                                                                                              |
| ---------------- | --------------------------------------------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------- |
| `label`          | text                                                      |            | the text of the button. Required, here or with `@Label()`                                                            |
| `description`    | text                                                      |            | a longer text, for example a tooltip                                                                                 |
| `icon`           | text                                                      |            | the name of an icon of your interface                                                                                |
| `intent`         | `positive`, `negative`, `warning`, `primary`, `secondary` |            | how the button looks: `negative` for something that destroys, `warning` for a risk, `primary` for the main action    |
| `order`          | number                                                    |            | the place among the buttons                                                                                          |
| `default`        | boolean                                                   | `false`    | as `@DbActionDefault()`. One per level                                                                               |
| `promptText`     | text, or `[one, many]`                                    |            | ask before it runs. `$1` is the key of the row, `$N` the number of rows: `["Cancel order $1?", "Cancel $N orders?"]` |
| `shortcut`       | one letter                                                |            | a hint for a key. The interface decides about Ctrl or Alt                                                            |
| `requiredFields` | list of fields                                            |            | [the fields](./action-rules) to load for the rule and for `@DbActionRow()`. Relations are not possible               |
| `disabled`       | function                                                  |            | [the rule](./action-rules). Needs `requiredFields`                                                                   |
| `onDisabledRows` | `"reject"`, `"skip"`                                      | `"reject"` | [several rows](./action-rules#rows-batch-mode): refuse all, or leave out those that are not allowed                  |
| `maxIds`         | number                                                    | `1000`     | the most ids in one request                                                                                          |
| `queryTarget`    | `true`, or `{ maxRows, batchSize }`                       | off        | allow [every matching row](./query-targets). The defaults are 10,000 and 500                                         |
| `table`          | a table                                                   |            | only for [a controller without a table](#bound-table-requirement)                                                    |

Entries of `@DbRowActions`, `@DbRowsActions`, `@DbTableActions` and `@DbActions` take the options up to `onDisabledRows`, and also:

| Option      | Meaning                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------ |
| `processor` | `"navigate"`, `"custom"` or `"backend"`: see [Buttons Without a Handler](./action-buttons) |
| `value`     | an address or a path. Required for `navigate` and `backend`, not allowed for `custom`      |
| `inputForm` | a [form](./action-forms#class-level-input-form), or `{ name, url }`. Not for `navigate`    |
| `level`     | `row`, `rows` or `table`, only in `@DbActions`                                             |

## Change an action in a subclass {#overrides}

A subclass can override the method of an action. The `@DbAction` of the override says only what changes:

```ts
import { Inherit } from "moost";

@Inherit()
export class OrdersBase extends AsDbController<typeof Order> {
  @Post("actions/ship")
  @DbAction<typeof Order, ["status"]>("ship", {
    label: "Ship",
    requiredFields: ["status"],
    disabled: perRow((order) => order.status !== "new"),
  })
  async ship(@DbActionID() id: { id: number }, @InputForm(ShipForm) input: ShipForm) {
    await this.table.updateOne({ ...id, status: "shipped", trackingCode: input.trackingCode });
  }
}

@TableController(Order)
export class OrdersController extends OrdersBase {
  @DbAction("ship", { label: "Send" })
  override ship(...args: Parameters<OrdersBase["ship"]>) {
    return super.ship(...args);
  }
}
```

- The base class needs `@Inherit()`: without it the app does not start. See [One policy for all tables](./request-policy#base-class).
- What you leave out comes from the base: the route, the options, the decorators of the parameters with the form. Here the rule stays.
- **One rule counts: the last one given.** With a `disabled` of your own, that of the base does not run. Repeat its conditions if they should stay.
- Your `requiredFields` are added to those of the base, so the method of the base still gets its fields.
- To switch something off, write it: `queryTarget: false`, or `disabled: perRow(() => false)`.
- Decorators on your parameters replace those of the base, and can change the level.
- With [`@Inherit(false)`](https://moost.org/moost/subclassing#overriding-decorated-methods) nothing comes from the base. Write the route and all decorators again.

## Entry in `/meta` {#meta-entry}

`meta.actions` is a list of `TDbActionInfo`. The options `label`, `description`, `icon`, `intent`, `order`, `default`, `promptText` and `shortcut` are sent as they are, together with:

| Key              | What it is                                                                                                                  |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `name`           | the name of the action                                                                                                      |
| `level`          | `row`, `rows` or `table`                                                                                                    |
| `processor`      | `backend` for methods, otherwise as in the entry                                                                            |
| `value`          | the path to call, the address to open, or the name for `custom`                                                             |
| `inputForm`      | the name of the form. It is at `/meta/form/<name>`, or at `formUrl` if that is there                                        |
| `queryTarget`    | `{ maxRows }`: the action can run on every matching row                                                                     |
| `disabled`       | the source text of the rule. Use [`$actions`](./action-availability) instead                                                |
| `owner`, `idMap` | for [actions on a view](./view-actions): the path of the table controller, and how to get its ids from the rows of the view |

`requiredFields`, `onDisabledRows`, `maxIds` and `table` are not sent. Methods come first in the list, then the entries above the class.

## In interceptors and helpers {#composables}

These functions give the same values as the parameters. They work inside the method, and in your [interceptors with the priority `INTERCEPTOR`](https://moost.org/moost/interceptors#order):

```ts
const id = await useDbActionId().load();
const input = await useDbActionInput().load(); // not checked yet: `@InputForm()` does that
const summary = useDbActionTarget().summary();
```

`useDbActionId()`, `useDbActionIds()`, `useDbActionRow()`, `useDbActionRows()` and `useDbActionInput()` have `load()`. [`useDbActionTarget()`](./query-targets#batches) works in every action for several rows.

## A controller without a table {#bound-table-requirement}

The ids are checked against a table. `AsDbController` and `AsDbReadableController` have one, and ignore the option `table`. On [a plain controller](./action-buttons#plain-controllers), set `table`. Without it:

- the ids cannot be checked, and every request is a `500` with `ACTION_TABLE_NOT_BOUND`;
- `@DbActionID()` alone also accepts a property `table` or `readable` of the class; a rule and `@DbActionRow()` need the option.

## Warnings {#warnings}

An action with a mistake is left out of `/meta`, and the log has a line that begins with `[moost-db actions]`. A method without any route is reported at the start. Everything else is found when `/meta` or `$actions` is read for the first time. So request `/meta` in a test, and look for this text.

::: danger An action that is not listed still runs
Its route is there. If its rule was the mistake, the action has no rule or a wrong one.
:::

| Mistake                                                                                      | Result                   |
| -------------------------------------------------------------------------------------------- | ------------------------ |
| no route, or a route other than `POST`                                                       | not listed               |
| no label; in `@DbActions` no `level`; an unknown `processor`                                 | not listed               |
| `@DbActionDefault()` without `@DbAction()`, also none in the base                            | not listed               |
| parameters for one and for several rows together; `@DbActionTarget()` with an id or a row    | not listed               |
| an id or a row together with `@Body()`. Use a [form](./action-forms) or `useDbActionInput()` | not listed               |
| `disabled` without `requiredFields`, or on an action for the table                           | not listed               |
| `queryTarget` on an action that is not for several rows                                      | not listed               |
| a rule or `@DbActionRow()` on a plain controller without `table`                             | not listed               |
| `value` missing for `navigate` or `backend`, or given for `custom`                           | not listed               |
| `inputForm` on `navigate`, or neither a form nor `{ name, url }`                             | not listed               |
| two actions with one name, or two different forms with one name                              | the second is not listed |
| two default actions for one level                                                            | the second is no default |
| two `@InputForm()`                                                                           | only the first counts    |
| `onDisabledRows: "reject"` with `@DbActionTarget()`                                          | ignored; it always skips |

### Value-help controllers {#value-help-controllers-are-excluded}

A [value-help controller](./dictionaries) has no actions, and its `actions` in `/meta` is always empty. An action on it stops the start with an error.

## Types and errors

| Export                                                                 | What it is                                                                               |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `DbActionOpts`, `TDbActionsEntry`                                      | the options of `@DbAction` and of an entry above a class                                 |
| `TDbActionDisabledVerdict`                                             | what a rule returns for a row: `boolean` or a text                                       |
| `TDbActionInfo`, `TDbAvailableActions`, `TDbActionTargetSummary`       | the entry in `/meta`, the answer of `/meta/actions`, the summary. Also in `@atscript/db` |
| `TDbActionTarget`, `TDbActionQueryTarget`, `TDbQueryTargetOpts`        | [query targets](./query-targets): the parameter, the `query` of a body, the option       |
| `TDbActionScopeContext`, `TDbActionScopePurpose`                       | the second argument of [`actionRowScope()`](./action-access#action-row-scope-candidates) |
| `TDbRowIdInput`, `TDbRowIdsContext`, `TDbRowIdPurpose`                 | the arguments of [`resolveRowIds()`](./old-ids)                                          |
| `ActionDisabledError`, `ActionDisabledErrorBody`                       | [the `409` of a rule](./action-requests#action-disabled-error)                           |
| `ActionTargetError`, `ActionTargetErrorBody`, `TActionTargetErrorCode` | [the errors of query targets](./query-targets#errors)                                    |

For a [decorator](https://moost.org/moost/custom-decorators) or a tool of your own, `getAtscriptDbMate()` reads what these decorators have stored, for example `getAtscriptDbMate().read(OrdersController.prototype, "ship")?.atscript_db_action`. For [an override](#overrides) these are only its own options. The keys are typed: `AtscriptDbMeta` for a class or method, `AtscriptDbParamsMeta` for a parameter.

## Next steps

- [Requests and Answers](./action-requests)
- [HTTP Client: actions](./client-actions)
