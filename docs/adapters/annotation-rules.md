---
description: "Which annotations a field takes along when it refers to a field of another interface, what forms must repeat, and how to add annotations with annotate blocks."
---

# References and `annotate` Blocks

A field can take its type from a field of another interface, `customerId: Customer.id`. And you can add annotations to an interface from outside, in an `annotate` block. This page says which annotations count in both cases.

## A field that refers to another {#references}

The field takes along what describes the **value**, and leaves what describes the **storage**:

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    id: number

    @meta.label 'E-mail'
    @expect.maxLength 100
    @db.index.unique
    @db.column 'mail'
    email: string.email
}

@db.table 'orders'
export interface Order {
    @meta.id
    id: number

    customerEmail: Customer.email
}
```

`customerEmail` has the label, the maximum length and the check for an e-mail address. It has **no** unique index, and its column is `customerEmail`.

| Comes along                                                                                                       | Stays where it is                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@meta.label` and other `@meta.*`                                                                                 | `@meta.id`, `@meta.required`, `@meta.default`, `@meta.readonly`                                                                                                                                                                                       |
| `@ui.*` for the value itself, such as `@ui.form.type`, `@ui.form.placeholder` and [`@ui.valueHelp`](./value-help) | `@ui.*` for its place: order, hidden, disabled or excluded in a form or table. Also `@ui.dict.*`, `@ui.nav.*`, `@ui.valueLabel` and what names a field next to it                                                                                     |
| `@expect.*`                                                                                                       | annotations of the interface, such as `@db.table` and `@db.http.path`                                                                                                                                                                                 |
| `@db.amount.currency 'EUR'`, `@db.amount.minor 'EUR'`, `@db.unit 'kg'`                                            | all other `@db.*` annotations of the field: indexes, defaults, column names, `@db.json`, `@db.encrypted`, `@db.ignore`, relations, search. Also `@db.amount.currency.ref`, `@db.amount.minor.ref` and `@db.unit.ref`, which name a field next to them |

So if the orders need an index on `customerEmail`, or if it must not be empty, write that there. This is the same for a reference to a reference, and for the fields of a [view](/views/define). The rules of the language: [What comes along](https://atscript.dev/packages/typescript/type-paths#what-comes-along).

**`extends` is different.** An interface that [extends another one](https://atscript.dev/packages/typescript/combine-types#extend-an-interface) gets all fields with all their annotations. The table annotations of the parent do not come along:

```atscript
import { Customer } from './shop'

@db.table 'vip_customers'
export interface VipCustomer extends Customer {
    level: number
}
```

`export type Client = Customer` makes no second table. It is another name for the same one.

## Forms {#forms}

A form is an interface without `@db.table`, often made of references. Two annotations say how a form sends a change, so the form has to [repeat them](https://ui.atscript.dev/forms/patch-rules#by-reference):

```atscript
@db.table 'suppliers'
export interface Supplier {
    @meta.id
    id: number

    @db.json
    tags?: string[]

    @db.patch.strategy 'merge'
    address?: {
        city: string
        zip?: string
    }
}

export interface SupplierForm {
    @db.json
    tags?: Supplier.tags

    @db.patch.strategy 'merge'
    address?: Supplier.address
}
```

- `@db.json`, and in the same way `@db.encrypted`, on a list: the form sends the whole list, not [changes of single items](/api/array-patches).
- [`@db.patch.strategy 'merge'`](/api/update-patch#merge-strategy): the form sends only the changed fields of the object.

The compiler warns when one is missing: `Field 'tags' references Supplier.tags, which carries @db.json — restate @db.json on this field …`.

## Annotate an interface from outside {#annotate-blocks}

You need this when another tool writes the `.as` file, or when the interface is in a package. The block may stand in [another file](https://atscript.dev/packages/typescript/ad-hoc-annotations):

```atscript
// src/invoice.as
import { Customer } from './shop'

@db.table 'invoices'
export interface Invoice {
    @meta.id
    id: number

    customerId: Customer.id

    customer?: Customer
}

annotate Invoice {
    @db.rel.FK
    @db.index.plain
    customerId

    @db.rel.to
    customer
}
```

- `annotate Invoice { … }` changes `Invoice` itself, everywhere.
- `export annotate Invoice as AdminInvoice { … }` makes a copy with more annotations. `Invoice` stays as it is. The copy is the same table, not a second one.
- Annotations for the interface stand in front of the block, `@db.depth.limit 1` for example.

The compiler checks the result as if you had written the annotations at the fields. Two annotations that exclude each other are found also when one of them comes from a block: `@db.encrypted cannot coexist with @db.index.unique`.

What does not work:

- **Annotations of different fields that need each other must be in the same block.** With `@db.rel.FK` in one block and its `@db.rel.to` in another, the compiler says `No @db.rel.FK on this interface points to 'Customer'`.
- **A relation needs the foreign key in the other interface itself.** `@db.rel.from` in one block does not see a `@db.rel.FK` that a block adds to the other interface.
- **Nested fields are not checked.** An annotation for `address.city` in a block is applied, also when it makes no sense there.

## Next steps

- [Annotation Reference](./annotations)
- [Foreign Keys](/relations/foreign-keys)
