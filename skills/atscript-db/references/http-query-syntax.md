# http-query-syntax (URLs of `/query`, `/pages`, `/one`, `/geo`)

Names without `$` = filter, with `$` = settings. In apps use [db-client.md](db-client.md), which writes these URLs. The same questions as objects: [queries.md](queries.md).

```
GET /tasks/query?status=open&$sort=-createdAt&$with=author($select=name)&$limit=20
GET /users/pages?role{admin,editor}&name~=/^al/i&$page=2&$size=25
GET /orders/query?status=paid&$groupBy=category&$select=category,sum(amount):total&$having=total>100
```

## Filter

| Write                                                 |                                                                                                                                            |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `a=x`, `a!=x`, `a>1`, `a>=1`, `a<1`, `a<=1`, `2<=a<7` | comparison, range. On SQL `a!=x` leaves out empty `a`                                                                                      |
| `a{x,y}`, `a!{x,y}`                                   | one of / none of. `a{}` finds nothing, `a!{}` everything                                                                                   |
| `a~=/^al/i`                                           | pattern (texts, whole numbers). No `*` wildcard. SQLite knows only `^ $ . .*` and escapes (else 400); SQLite and MySQL ignore the flag `i` |
| `$exists=a,b`, `$!exists=a` or `a=null`               | has a value (all of them) / is empty. The only filter a JSON column takes on SQL                                                           |
| `x&y`, `x^y`, `!(x)`, `(x^y)&z`                       | and, or, not, group. **`&` binds stronger than `^`**                                                                                       |
| `address.city=Rome`                                   | nested field stored as columns                                                                                                             |

**Quoting:** a value of letters, digits, `_`, `.`, inner `-` needs no quotes; everything else does, in single quotes, else 400 `Malformed query string`: `email='a@b.c'`, `path='a/b'`, `city='New%20York'`. Inside: `\'` and `\\`. A text that looks like a number, `null` or `true` too: `version='1.0'`. Not quoted: the key in `/one?email=a@b.c`, the text of `$search`.

```ts
const quote = (s: string) => encodeURIComponent(`'${s.replace(/[\\']/g, "\\$&")}'`);
```

- **Never `URLSearchParams`**: it writes a space as `+`, which is a plus here. Use `%20`; write an arithmetic plus as `%2B`, a literal `,` in a list of settings as `%2C`.
- curl: `-g` (because of `{ }`), double quotes, `\$`.
- **Too long for a URL** (from about 8,000 characters): `POST` to the same path (`/query`, `/pages`, `/geo`, also of value help) with JSON `{ "q": "<the text after ?>" }`, up to 1 MB, 5,000 conditions, 30,000 values; `#` as `%23`, nothing after `?` in the address. The server runs its own `GET` route, so guards, permissions and overrides count; interceptors of the app and the class run twice (rate limits count 2; one that wraps answers wraps twice). An own `POST` route at that path wins and turns the feature off for the controller. A guard of the app that refuses every `POST` must let these pass. `/meta`: `readsByPost: true`. The client switches by itself above 7,000 characters.
- No slash before `?`: `/tasks?…`, not `/tasks/?…` (404).

**Values** are checked against the type of the field; one that does not fit is a 400 naming the field: `price=high`, `quantity>2.5` (integer), `gift=yes`, a date text for a timestamp (write milliseconds). `decimal` / `long` compare exactly. Rules: [queries.md](queries.md#value-types).

## Relational predicates — `$some` / `$none`

```
?customer=$some(address.city=Berlin&vip=true)   ?orders=$some()   ?orders=$none(status=new)
?customer=$some(orders=$some(quantity>5))       ?!(customer=$some(vip=true))
```

- The relation needs `@db.rel.filterable`; inside stand unprefixed fields of the related table and all operators.
- Negate with `$none(…)` or `!( … )`; `customer!=$some(…)` is a 400.
- At most 3 levels and 8 predicates per request. Allowed on `/query`, `/pages`, `/geo` and inside `$with`; not in `$having`, not to name a row.
- `customer.name=x` is a 400 (`NAVIGATION_PATH`): use `$some` to filter, `$with` to load.

## Parameters

An unknown parameter, or one the endpoint does not take, is a 400 `INVALID_QUERY` with `errors[0].path` = its name.

| Parameter                                         | Where        |                                                                                                                                                                                                         |
| ------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$sort=-a,b:last`                                 | query, pages | `-` descending; `:first` / `:last` = place of empty values. Ties by key. `/pages` without it: by primary key; `/query`: no order                                                                        |
| `$select=a,b` / `$select=-a`                      | all          | only / all but; mixing is a 400. `address` = whole object. The key always comes along. Totals only on `/query`                                                                                          |
| `$limit`, `$skip`                                 | query, geo   | default **1000** rows; totals have no default. `0` = none. **No maximum**: cap it in `validateControls` ([moost-db.md](moost-db.md))                                                                    |
| `$page`, `$size`                                  | pages, geo   | default 1 and 10, also no maximum                                                                                                                                                                       |
| `$count`                                          | query        | a number instead of rows; `$count=false` counts too: leave it out                                                                                                                                       |
| `$with=a,b.c`                                     | all          | relations, `$with=customer($select=name),items(price>5&$sort=-price&$limit=3&$with=product)`. Max 4 levels. `$limit` counts per parent and has no default. The filter chooses related rows, not parents |
| `$actions=true`                                   | all          | [actions.md](actions.md#row-availability)                                                                                                                                                               |
| `$search=text`, `$index=name`                     | query, pages | [search.md](search.md). **Ignored, so ALL rows, on a table that cannot be searched**: look at `searchable` in `/meta`                                                                                   |
| `$rank=false`, `$snippet=body:32`, `$fuzzy=1`     | query, pages | no relevance order / excerpts / typing errors (MongoDB Atlas only)                                                                                                                                      |
| `$search=text&$vector=index`, `$threshold=0.7`    | query, pages | vector search; `$vector` is the name of the INDEX (default: the field's name); needs `computeEmbedding()` (else 501). Without `$search` it is ignored                                                   |
| `$center=lng,lat`, `$maxDistance`, `$minDistance` | geo          | meters, longitude first: [geo-search.md](geo-search.md)                                                                                                                                                 |
| `$groupBy`, `$having`, `$rowOrder`, `$from=(…)`   | query        | [below](#totals)                                                                                                                                                                                        |
| `$onConflict=ignore`                              | POST         | [moost-db.md](moost-db.md)                                                                                                                                                                              |

## Totals

| In `$select`                                                        |                                                                                                              |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `count(*):n`, `sum(amount):total`, `countDistinct(a,b):n`           | without a name: `count_star`, `sum_amount`, `countDistinct_a_b`                                              |
| `count(*\|status=new):fresh`, `sum(amount\|status{paid,sent}):paid` | only rows that match the filter after `\|`; name required                                                    |
| `sum(price*qty):gross`, `expr(gross/n):mean`                        | calculations; name required                                                                                  |
| `last(status):state` with `$rowOrder=createdAt`                     | first / last row of the group                                                                                |
| `bucket(createdAt,week,'Europe/Berlin',sun):week`                   | period; its name must be in `$groupBy`. Quote a zone with `/`, labels in `$having` too: `week>='2026-03-01'` |

- Totals without `$groupBy` = one row. Only on `/query`; no `$with`.
- `$having` and `$sort` take names of results only: totals or `$groupBy` fields.
- Two levels: `$from=($groupBy=customerId&$select=sum(total):spent)&$select=avg(spent):mean`; the filter of the rows stands outside `$from`.
- Meaning and limits: [aggregation.md](aggregation.md), [calendar-buckets.md](calendar-buckets.md).

## What is refused (400)

| Field                                                        | Filter, sort, group                                  | `$select`                            |
| ------------------------------------------------------------ | ---------------------------------------------------- | ------------------------------------ |
| unknown, or hidden by the controller                         | `UNKNOWN_FIELD`                                      | same                                 |
| not `@db.column.filterable` / `.sortable` in `'manual'` mode | `FIELD_NOT_PERMITTED`                                | ok                                   |
| nested object (`address`)                                    | `FIELD_NESTED_OBJECT`; `=null` / `!=null` ok         | ok, whole object                     |
| JSON column or list                                          | filter only `$exists`, no sort (SQL)                 | ok, whole value                      |
| path inside a JSON column                                    | `FIELD_IN_JSON` on SQL; MongoDB and memory filter it | same                                 |
| relation path                                                | `NAVIGATION_PATH`                                    | same: `$with=customer($select=name)` |
| `@db.encrypted`                                              | `FIELD_ENCRYPTED`                                    | ok                                   |
| `@db.writeOnly`                                              | `FIELD_WRITE_ONLY`                                   | left out without an error            |
| `@db.compute.host`                                           | `FIELD_HOST_COMPUTED`                                | ok, not in totals                    |

Docs: https://db.atscript.dev/http/query-syntax , https://db.atscript.dev/http/query-parameters , https://db.atscript.dev/http/aggregates
