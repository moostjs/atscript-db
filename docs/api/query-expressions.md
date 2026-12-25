---
description: "The grammar of the back-tick conditions in views and relations."
---

# Conditions in the Model

Some annotations of a view or a relation take a condition. You write it between back-ticks:

```atscript
import { Order, Customer } from './shop'

@db.view 'open_orders'
@db.view.for Order
@db.view.joins Customer, `Customer.id = Order.customerId`
@db.view.filter `Order.status != 'shipped' and Order.total >= 10`
export interface OpenOrder {
    id: Order.id
    total: Order.total
    customer: Customer.name
}
```

This form exists only in `.as` files. In TypeScript you write a [filter](/api/filters).

## Where it stands

| Annotation                                                              | The condition says                        | A name without a table is a field of          |
| ----------------------------------------------------------------------- | ----------------------------------------- | --------------------------------------------- |
| [`@db.view.filter`](/views/#view-filters)                               | which rows the view has                   | the table of `@db.view.for`                   |
| [`@db.view.joins`](/views/joins), second value                          | which rows belong together                | the table of `@db.view.for`                   |
| [`@db.view.having`](/views/aggregation-views)                           | which groups the view has                 | the view itself; only such names are possible |
| [`@db.agg.*`](/views/aggregations#conditional-aggregates), second value | which rows a total takes                  | the table of `@db.view.for`                   |
| [`@db.rel.filter`](/relations/navigation#db-rel-filter)                 | which related rows belong to the relation | the related table                             |

Name a field as `Order.status`. A nested field is `Customer.address.city`.

## Comparisons

| Write                                                | True when the field                               |
| ---------------------------------------------------- | ------------------------------------------------- |
| `status = 'new'`, `status != 'new'`                  | is, or is not, this value                         |
| `total > 10`, `>=`, `<`, `<=`                        | is above, from, below, up to                      |
| `status in ('new', 'paid')`, `status not in ('new')` | is, or is not, in the list                        |
| `note exists`, `note not exists`                     | has a value, or has none                          |
| `name matches /^al/i`                                | matches the [pattern](/api/filters#text-patterns) |

- On the right side stands a value or another field: `` `Customer.id = Order.customerId` ``. In a list there are only values.
- A value is a number, `true`, `false`, `null`, or text in single or double quotes.
- Calculations are not possible. Use a [computed column](/views/computed-columns) and compare that one in `@db.view.having`.
- `matches` is for `@db.rel.filter`. In a view it works only on MongoDB, and there only in `@db.view.filter`. Everywhere else the [schema sync](/sync/) fails with `matches is not supported in view predicates`.

## And, or, not

```atscript
@db.view.filter `(Order.status = 'new' or Order.status = 'paid') and not (Order.total < 10)`
```

`not` counts first, then `and`, then `or`. Use parentheses for another order. `&&`, `||` and `!` are compile errors.

## Next steps

- [Define a View](/views/define)
- [Relation Fields](/relations/navigation)
