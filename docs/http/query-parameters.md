---
description: Every parameter of the read requests, with its default and the requests that take it.
---

# Query Parameters

Names without a `$` are filters: see [Filter, Sort and Page](./query-syntax). A read with a parameter that it does not take is a `400`.

The columns: `/query`, `/pages`, `/one` (both forms) and `/geo`.

## Rows and fields

| Parameter              | query | pages | one | geo | Default                   | Meaning                                                                                                |
| ---------------------- | :---: | :---: | :-: | :-: | ------------------------- | ------------------------------------------------------------------------------------------------------ |
| a filter, `status=new` |   ✓   |   ✓   |     |  ✓  | all rows                  | [Filter](./query-syntax#filter). On `/one?…` the names are the key of the row                          |
| `$sort`                |   ✓   |   ✓   |     |     | `/pages`: the primary key | [Sort](./query-syntax#sort): `$sort=-quantity,product:last`. `$order` is the same                      |
| `$select`              |   ✓   |   ✓   |  ✓  |  ✓  | all fields                | [Choose fields](./query-syntax#projection-select); on `/query` also [totals](./aggregates)             |
| `$limit`, `$skip`      |   ✓   |       |     |  ✓  | 1000, 0                   | [How many rows, from where](./query-syntax#page-pagination-page-size). Totals have no default limit    |
| `$page`, `$size`       |       |   ✓   |     |  ✓  | 1, 10                     | Page number and rows per page. `0` counts as 1. `/geo` answers in pages only when one of them is given |
| `$count`               |   ✓   |       |     |     |                           | [The number of rows](./query-syntax#count) instead of the rows. `$count=false` counts too              |
| `$with`                |   ✓   |   ✓   |  ✓  |  ✓  | no related rows           | [Load related rows](./advanced), at most 4 levels                                                      |
| `$actions=true`        |   ✓   |   ✓   |  ✓  |  ✓  | off                       | [Which actions each row allows](./action-availability)                                                 |

## Search

| Parameter                      | query | pages | one | geo | Default           | Meaning                                                                                                            |
| ------------------------------ | :---: | :---: | :-: | :-: | ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| `$search`                      |   ✓   |   ✓   |     |     |                   | [Text search](/search/)                                                                                            |
| `$index`                       |   ✓   |   ✓   |     |  ✓  | the default index | The index to use, for text, vector and geo                                                                         |
| `$fuzzy`                       |   ✓   |   ✓   |     |     |                   | [Allow typing errors](/search/) on MongoDB Atlas                                                                   |
| `$snippet`                     |   ✓   |   ✓   |     |     |                   | [Excerpts](/search/snippets) of a field: `$snippet=body:32`                                                        |
| `$rank`                        |   ✓   |   ✓   |     |     | `true`            | `$rank=false`: [do not sort by relevance](/search/ranking)                                                         |
| `$vector`                      |   ✓   |   ✓   |     |     |                   | [Vector search](/search/vector-search) with this index, by default named like its field, for the text of `$search` |
| `$threshold`                   |   ✓   |   ✓   |     |     |                   | The lowest score of a vector search, 0 to 1                                                                        |
| `$center`                      |       |       |     |  ✓  | required          | [Geo search](/search/geo-search#http-access-get-geo): longitude, latitude                                          |
| `$maxDistance`, `$minDistance` |       |       |     |  ✓  |                   | In meters                                                                                                          |

## Totals

Only on `/query`. How to write them is in [Totals in the URL](./aggregates).

| Parameter   | Meaning                                                          |
| ----------- | ---------------------------------------------------------------- |
| `$groupBy`  | The fields to group by                                           |
| `$having`   | A filter on the groups                                           |
| `$rowOrder` | The order of the rows inside a group, for `first()` and `last()` |
| `$from`     | The inner level of [totals of totals](/api/two-level-aggregates) |

## Writes

`POST` takes `$onConflict=ignore` or `$onConflict=error`, the default: see [Skip rows that exist](./crud#post-insert-ignore). `PUT` and `PATCH` ignore parameters. `DELETE /order_items?orderId=1&productId=7` names a row by its key.

Which parameters a controller takes for the current user is in `crud` of [`/meta`](./meta#crud). `QUERY_CONTROLS`, `PAGES_CONTROLS` and `ONE_CONTROLS` from `@atscript/moost-db` are the full lists.
