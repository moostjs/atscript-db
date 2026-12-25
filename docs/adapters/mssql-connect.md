---
description: "Connect Atscript DB to SQL Server or Azure SQL: the address and its keys, encryption, an ADO connection string, your own driver or pool, and the settings that the database needs."
---

# Connect to SQL Server

`createAdapter()` of `@atscript/db-mssql` takes an address and the options `pool` and `logger`, as shown on [SQL Server](./mssql#connect). This page is about the rest: the keys of the address, your own driver or pool, and the settings that the database needs.

## The address {#url}

```text
mssql://user:password@host:port/database?key=value&key=value
```

`sqlserver://` works the same. Write a special character of the user name or the password in percent-encoding, such as `p%40ss` for `p@ss`.

| Key                      | Default                | Meaning                                                                   |
| ------------------------ | ---------------------- | ------------------------------------------------------------------------- |
| `encrypt`                | `true`                 | encrypts the connection                                                   |
| `trustServerCertificate` | `false`                | accepts a certificate that no authority signed                            |
| `instanceName`           | none                   | a named instance of SQL Server, such as `SQLEXPRESS`                      |
| `appName`                | none                   | the name of your app, which the server shows for each connection          |
| `connectTimeout`         | the default of `mssql` | milliseconds to wait for a connection                                     |
| `requestTimeout`         | none                   | milliseconds that a query may take. Without it, a query has no time limit |

- The flags take `true` or `false`, or `1` or `0`.
- An unknown key throws, and names the keys there are. Such an error never shows the address, so the password stays out of your logs.
- A server on your own computer usually has a certificate that it signed itself. Add `?trustServerCertificate=true` there, and keep it off for a hosted server.

An ADO connection string works too:

```text
Server=localhost,1433;Database=shop;User Id=app;Password=secret;TrustServerCertificate=true
```

## Your own driver or pool {#own-pool}

Create the driver yourself for another kind of login, for a pool that your app has already, or to see the warnings of the adapter:

```ts
// src/db.ts
import { DbSpace } from "@atscript/db";
import { MssqlAdapter, MssqlDriver } from "@atscript/db-mssql";

const driver = new MssqlDriver("mssql://app:secret@localhost:1433/shop", {
  pool: { max: 20 },
  logger: { warn: (message: string) => console.error("database:", message) },
});

export const db = new DbSpace(() => new MssqlAdapter(driver), {
  onClose: () => driver.close(),
  logger: console,
});
```

`MssqlDriver` takes an address, an ADO connection string, a [settings object of `mssql`](https://github.com/tediousjs/node-mssql#readme), or a `ConnectionPool` of `mssql` that you made. Its second argument takes `pool` and `logger`, the same options as `createAdapter()`.

- **A settings object** is the way to other logins, such as Microsoft Entra ID. It gets the defaults of the driver: no time limit for queries (`requestTimeout: 0`), `options.abortTransactionOnError: false`, which keeps [`XACT_ABORT`](#database-settings) off, and `options.useUTC: true`. Your own values win.
- **A pool of your own** keeps its settings. Give it the same values.
- `driver.close()` closes your pool too.

<!-- AZURE: Microsoft Entra ID logins through a settings object of mssql (its `authentication` option) are not tested yet; the Azure pass uses a SQL login. Keep "such as Microsoft Entra ID" only if the pass or a probe confirms it. -->

The `logger` of the driver gets the errors of the pool. The `logger` of the [`DbSpace`](/guide/connect#space-options) gets the warnings about the settings below, at schema sync.

## Settings of the database {#database-settings}

| Setting                                                                  | Atscript DB needs              | Otherwise                                                                                                        |
| ------------------------------------------------------------------------ | ------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `QUOTED_IDENTIFIER`, `ANSI_NULLS`                                        | ON, the default of the driver  | the first query fails: `SQL Server sessions run with QUOTED_IDENTIFIER OFF; the adapter needs it ON …`           |
| `READ_COMMITTED_SNAPSHOT`                                                | ON, recommended                | reads and writes wait for each other: see [Transactions and Locks](./mssql-transactions#read-committed-snapshot) |
| `XACT_ABORT`                                                             | OFF, the default of the driver | every failed statement ends its whole [transaction](./mssql-transactions#xact-abort)                             |
| `ANSI_WARNINGS`, `ARITHABORT`, `ANSI_PADDING`, `CONCAT_NULL_YIELDS_NULL` | ON, the default of the driver  | the filtered indexes of [unique fields that may be empty](./mssql-schema#unique-optional) need them              |

For the last three rows, a `DbSpace` with a `logger` writes a warning at schema sync, once per driver, for example:

```text
[atscript/db-mssql] sessions run with XACT_ABORT ON: any failed statement then ends its whole transaction. The adapter expects it OFF.
```

## Next steps

- [SQL Server](./mssql): versions, text, column types
- [Transactions and Locks on SQL Server](./mssql-transactions)
- [Connect to the Database](/guide/connect): `DbSpace` and its options
