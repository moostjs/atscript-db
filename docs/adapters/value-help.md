---
description: "Tell forms and filters where the allowed values of a field come from: a foreign key, a dictionary, a view, or the values already stored."
---

# Value Help

In a form for an order nobody wants to type the number of a customer. A list to pick from is called **value help**. In the model you say where the values of a field come from. [`/meta`](/http/meta) sends that to the browser, and [Atscript UI](https://ui.atscript.dev/forms/references) makes a selection field with a search of it.

| Where the values are                                | Write at the field                                |
| --------------------------------------------------- | ------------------------------------------------- |
| in another table                                    | [`@db.rel.FK`](#foreign-key)                      |
| in a dictionary, without a foreign key              | [`@ui.valueHelp Country, 'code'`](#ui-value-help) |
| in a view of the table, for a better list           | [both](#fk-with-view-picker)                      |
| in the column itself: the values that rows have now | [`@ui.valueHelp.distinct`](#distinct-values)      |

The annotations with `@ui` come from `@atscript/ui`. [Install it](https://ui.atscript.dev/guide/installation#atscript-config) and add its plugin, `uiPlugin()`:

```js
// atscript.config.js
import uiPlugin from "@atscript/ui/plugin";

export default defineConfig({
  plugins: [ts(), dbPlugin(), uiPlugin()],
});
```

## A foreign key {#foreign-key}

A foreign key is enough. The field shows a list of customers:

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    @meta.label 'Name'
    name: string

    active: boolean
}

@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    customerId: Customer.id
}
```

The list needs a [controller](/http/setup) for `Customer`. Its path is in `/meta` of the orders by itself: see [Routes](/http/routes#value-help).

**In a form, `@db.rel.FK` is only this sign.** An interface without `@db.table`, such as a form or the input of an action, has no foreign keys in the database. There the annotation says: pick from here. It may also point to a view or to a [dictionary in your code](/http/dictionaries):

```atscript
export interface AssignForm {
    @db.rel.FK
    customerId: Customer.id
}
```

In a table it may not: there it is a [real foreign key](/relations/foreign-keys), and the target must be a table. In both cases the target is a field with `@meta.id` or `@db.index.unique`.

A field that refers to such a field has the list too, for example `customerId: Order.customerId` in a view.

## A dictionary without a foreign key {#ui-value-help}

Sometimes the values are in a dictionary, but the database should not enforce it: a list of countries, or a table with the values of many attributes. Use `@ui.valueHelp` with the dictionary and the field whose value is stored:

```atscript
// src/product.as
@db.table 'attribute_values'
export interface AttributeValue {
    @meta.id
    attribute: string

    @meta.id
    value: string
}

@db.table 'products'
export interface Product {
    @meta.id
    id: number

    @ui.valueHelp AttributeValue, 'value', `attribute = 'color'`
    color?: string
}
```

- The third value is [a filter for the list](https://ui.atscript.dev/forms/reference-bindings#show-only-a-part-of-the-table). Here only colors are shown.
- It changes nothing in the database, and nothing is checked when a row is written.
- If a field has both, `@ui.valueHelp` wins over `@db.rel.FK`.

::: warning The filter protects nothing
The browser adds it to its requests. Whoever may read the dictionary can also read it without the filter. To limit the rows, use the [controller of the dictionary](/http/row-access).
:::

## A foreign key with a better list {#fk-with-view-picker}

The foreign key of a table must point to a table. But the list may come from a view of it, for example with fewer rows. Write both annotations:

```atscript
import { Customer } from './shop'

@db.view 'active_customers'
@db.view.for Customer
@db.view.filter `Customer.active = true`
export interface ActiveCustomer {
    @meta.id
    id: Customer.id

    name: Customer.name
}

@db.table 'invoices'
export interface Invoice {
    @meta.id
    id: number

    @db.rel.FK
    @db.rel.onDelete 'restrict'
    @ui.valueHelp ActiveCustomer, 'id'
    customerId: Customer.id
}
```

The `@meta.id` in the view tells that each customer is there only once. The database still protects the invoices: a customer with an invoice cannot be deleted, the answer is a `409`. The list shows only active customers.

## Values that are there already {#distinct-values}

For a field such as `city` you may want to offer the cities that the rows have. That needs no dictionary:

```atscript
@db.table 'suppliers'
export interface Supplier {
    @meta.id
    id: number

    @ui.valueHelp.distinct
    city: string
}
```

The browser asks the controller of the table itself for the groups, with [`$groupBy=city`](/http/aggregates). So clients must be allowed to filter and to group by the field:

- With [`@db.table.filterable 'manual'`](/http/query-gate) the field needs `@db.column.filterable`.
- If the table has [dimensions](/api/dimensions), the field must be one.
- A [permission layer](/http/permissions) that removes `$groupBy` also removes the list.

## Next steps

- [Serve a Dictionary](/http/dictionaries): lists that are in no table
- <a id="client-resolution-order"></a>[References in Atscript UI](https://ui.atscript.dev/forms/references): labels, columns and search of the list
- [Foreign Keys](/relations/foreign-keys)
