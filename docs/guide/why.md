---
description: Which problem Atscript DB solves, how it differs from Prisma and Drizzle, when to choose it and when not to.
---

# Why Atscript DB

Think of an order in a web shop. It is a table in the database, a type in your code, a set of rules for incoming requests, some endpoints of an API, and a form on the screen. Often each of them is written in its own place and its own language. When the order gets a new field, you change all of them.

With Atscript DB you change one file. The table, the type, the rules and the API follow from the [model](/guide/quick-start). With [Atscript UI](https://ui.atscript.dev/forms/hello-world), the form does too.

## What is different

- **The rules are in the model.** `@expect.min 1` above a field is checked on each write, and a browser can check a form with the same rule. You need no second schema for validation.
- **There are no migration files.** [Schema sync](/sync/) compares the model with the real database and applies the difference. You see the plan first, and a change that would lose data asks for your consent.
- **You name the related rows that you want.** Nothing is loaded behind your back. Each relation costs one extra query for all rows together, or two for many-to-many, but never one per row.
- **A tree is saved in one call.** An order, its new customer and its items go in as [one object](/relations/deep-operations), in one transaction.
- **The API follows the model.** One small class gives you [endpoints](/http/) to filter, sort, page and write.

## Compared with other libraries

|                                 | Atscript DB                        | Prisma                                                                                                                                                                                       | Drizzle                                                                                       |
| ------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| You describe tables in          | `.as` files                        | [its own schema language](https://www.prisma.io/docs/orm/contract-authoring/the-data-contract), or [TypeScript](https://www.prisma.io/docs/orm/contract-authoring/typescript-schema-builder) | TypeScript                                                                                    |
| Change of the schema            | the difference is applied          | [migrations](https://www.prisma.io/docs/orm/migrations/how-migrations-work) that you can edit, or [the difference is applied](https://www.prisma.io/docs/cli/db-update)                      | [SQL migration files, or the difference is applied](https://orm.drizzle.team/docs/migrations) |
| Start from an existing database | write the models by hand           | [reads the schema from it](https://www.prisma.io/docs/cli/contract-infer), on PostgreSQL                                                                                                     | [reads the schema from it](https://orm.drizzle.team/docs/migrations)                          |
| Your own SQL                    | through the driver of the database | [supported](https://www.prisma.io/docs/orm/reference/raw-queries)                                                                                                                            | [close to SQL by design](https://orm.drizzle.team/docs/overview)                              |

## When to choose it

- You want types, rules, tables and an API from one description.
- You build with [Moost](https://moost.org/moost/what) or [Atscript UI](https://ui.atscript.dev/guide/what).
- Your product must run on more than one database, for example SQLite on a laptop and PostgreSQL on the server.

## When not to

- **You like to write SQL, and to see it.** Drizzle is made for that.
- **You need a history of schema changes with a way back.** Sync knows the model and the database, and no steps between them.
- **You start from a large existing database.** No command makes `.as` files from it. You would write the models by hand.
- **You need vector search on MySQL or SQL Server 2022.** Take [another database](/adapters/) for it.
- **You cannot have a build step.** Models are compiled before your code runs.
- **Your runtime has no `node:async_hooks`.** Transactions need it. Node.js has it.
- **You want a big community.** Atscript is a small project, and you will find few answers and courses.

## Next steps

- [Quick Start](/guide/quick-start): two tables in SQLite, in five minutes
- [Core Concepts](/guide/): the words that this documentation uses
- [Databases](/adapters/): what each of them can do
