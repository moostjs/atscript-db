---
description: "Serve a list of values that is in no table: from an array in your code or from another service, with search and paging, and per user."
---

# Serve a Dictionary

A selection field needs a list of values, but not every list is in a table: the countries you deliver to, or the warehouses of another system. A small controller serves such a list like a table, and [value help](/adapters/value-help) can use it.

## A list in your code {#json}

Describe an entry, and point the field of a form to it:

```atscript
// src/country.as
export interface Country {
    @meta.id
    code: string

    @meta.label 'Country'
    @ui.dict.filterable
    @ui.dict.sortable
    name: string
}

export interface AddressForm {
    city: string

    @db.rel.FK
    country: Country.code
}
```

`Country` is no table, so it has no `@db.table`. The two `@ui` lines are [hints for the browser](#hints). They need the [plugin of `@atscript/ui`](/adapters/value-help); without it, leave them out. The controller gets the rows:

```ts
// src/countries.controller.ts
import { AsJsonValueHelpController } from "@atscript/moost-db";
import { Controller, Inherit, Moost } from "moost";
import { Country } from "./country.as";

const countries = [
  { code: "DE", name: "Germany" },
  { code: "ES", name: "Spain" },
  { code: "NL", name: "Netherlands" },
];

@Inherit()
@Controller("countries")
export class CountriesController extends AsJsonValueHelpController<typeof Country> {
  constructor(app: Moost) {
    super(Country, countries, app, "countries");
  }
}
```

```http
GET /countries/query?$search=land&$sort=name
```

```json
[{ "code": "NL", "name": "Netherlands" }]
```

::: warning Do not forget `@Inherit()`
[Without it](https://moost.org/moost/subclassing#controller-inheritance) the controller has no routes, and every request is a 404. Moost warns at the start: `CountriesController does not bind the route handler(s) …`.
:::

- Register it like every other controller. Forms that point to `Country` then get the path `/countries` in [`/meta`](./meta).
- The fourth value is a name for the log. A fifth, `{ canonical: true }`, is for a dictionary [on several paths](./routes#several-controllers).

## The requests {#routes}

| Request                                               | Answer                                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `GET /countries/query`                                | the rows, all of them without `$limit`                                                     |
| `GET /countries/pages?$page=1&$size=10`               | one page and the number of all matches, by the key if there is no `$sort` and no `$search` |
| `GET /countries/one/NL`, `GET /countries/one?code=NL` | one row, or `404`                                                                          |
| `GET /countries/meta`                                 | the fields with labels                                                                     |

[Filters, `$sort`, `$select`](./query-syntax) and `$search` work as with a table, on the fields at the top of the interface. A field inside an object cannot be used: `?address.city=Rome` is a `400`. These requests are refused too:

- `$groupBy` and totals: `400`,
- `$snippet`: `400` with `NOT_SUPPORTED`,
- writes: there are no such routes. [Actions](./actions) are not possible either.

## What the list offers {#hints}

Three annotations of [`@atscript/ui`](https://ui.atscript.dev/forms/annotations#foreign-keys-asref-value-help) tell the browser which controls to show. **They are only hints**: the server accepts every filter and sort.

| Annotation            | At                 | Meaning                                                                                            |
| --------------------- | ------------------ | -------------------------------------------------------------------------------------------------- |
| `@ui.dict.filterable` | field              | offer a filter                                                                                     |
| `@ui.dict.sortable`   | field              | offer sorting                                                                                      |
| `@ui.dict.searchable` | field or interface | `$search` looks into this field. Without it, or at the interface, into all fields of type `string` |

`$search` finds a part of the text and ignores upper and lower case.

## Different rows per user {#scoping}

The three methods that [limit the rows](./row-access) and [hide fields](./field-access) of a table work here too. This list shows a user only the warehouses of the own company, and never the internal code:

```ts
import { AsJsonValueHelpController, type ValueHelpSelect } from "@atscript/moost-db";
import type { FilterExpr } from "@atscript/db";
import { Controller, Inherit, Moost } from "moost";
import { currentCompany } from "./session"; // your own: reads the session
import { Warehouse } from "./warehouse.as";
import { warehouses } from "./warehouses";

type Row = (typeof warehouses)[number];

@Inherit()
@Controller("warehouses")
export class WarehousesController extends AsJsonValueHelpController<typeof Warehouse, Row> {
  constructor(app: Moost) {
    super(Warehouse, warehouses, app, "warehouses");
  }

  protected override transformFilter(filter: FilterExpr): FilterExpr {
    return { $and: [filter, { company: currentCompany() }] };
  }

  protected override hasField(path: string) {
    return !["company", "internalCode"].includes(path) && super.hasField(path);
  }

  protected override transformProjection(select?: ValueHelpSelect<Row>) {
    const visible = ["id", "name"];
    if (!Array.isArray(select)) return visible;
    const kept = select.filter((field) => visible.includes(String(field)));
    return kept.length > 0 ? kept : visible; // an empty list would read every field
  }
}
```

- `transformFilter()` also holds for `/one`: a row of another company is a `404`.
- `hasField()` refuses requests that name the field, and `$search` does not look into it. `transformProjection()` takes it out of the rows. You need both.
- `transformFilter()` and `transformProjection()` may be `async`, `hasField()` may not. [`prepareRequest()`](./request-policy) runs before all of them.
- `/meta` still names the hidden fields. Take them out with [`applyMetaOverlay()`](./meta-hooks#applymetaoverlay).

::: danger The rows are sent as they are
A property that the interface does not declare is in the answer too. Return only a fixed list of fields, as above, when your rows contain more than everybody may see.
:::

## Your own source {#own-source}

If the list is in another service, or too long for an array, extend `AsValueHelpController` and write two methods:

```ts
import { AsValueHelpController, type ValueHelpQuery } from "@atscript/moost-db";
import { Controller, Inherit, Moost } from "moost";
import { crm } from "./crm"; // your own client
import { Partner } from "./partner.as";

type Row = { id: string; name: string };

@Inherit()
@Controller("partners")
export class PartnersController extends AsValueHelpController<typeof Partner, Row> {
  constructor(app: Moost) {
    super(Partner, "partners", app);
  }

  protected async query({ controls }: ValueHelpQuery<Row>) {
    const { items, total } = await crm.searchPartners({
      text: controls.$search,
      offset: controls.$skip ?? 0,
      limit: controls.$limit ?? 20,
    });
    return { data: items, count: total };
  }

  protected async getOne(id: string | number) {
    return crm.getPartner(String(id)); // null if there is none
  }
}
```

- `query()` gets `filter` and `controls` after your methods for rows and fields have changed them. **Apply all of them**, also `filter`, `$sort` and `$select`, or refuse what you do not support by throwing an [error](./errors#own-endpoints).
- `getOne()` returns the complete row. `transformFilter()` and `transformProjection()` are applied to it afterwards.

## Next steps

- [Value Help](/adapters/value-help): how a field points to the list
- [Serve a Table](./setup): when the values are in a table, an ordinary controller is enough
