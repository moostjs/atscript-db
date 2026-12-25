---
description: "Serve data that is in no database, such as jobs or the state of a queue, as a read-only table with filters, paging and actions."
---

# Show Runtime Data as a Table

Some data is in no database: scheduled jobs, the state of a queue, rows from another service. With the [in-memory database](./memory) you can show it as a table. You write a function that returns the rows, and your users get filters, sorting, paging and [actions](/http/actions) for them.

```atscript
// src/job.as
@db.table 'jobs'
export interface Job {
    @meta.id
    name: string

    state: 'waiting' | 'running' | 'failed'

    runs: number.int

    nextRunAt?: number.timestamp
}
```

```ts
// src/jobs-db.ts
import { createAdapter, setMemoryProvider } from "@atscript/db-memory";
import { Job } from "./job.as.js";
import { scheduler } from "./scheduler.js"; // your code

export const jobsDb = createAdapter();

setMemoryProvider(jobsDb, Job, async () => {
  const list = await scheduler.list();
  return list.map((job) => ({
    name: job.id,
    state: job.lastError ? "failed" : "waiting",
    runs: job.count,
  }));
});

export const jobs = jobsDb.getTable(Job);
```

```ts
await jobs.findManyWithCount({ filter: { state: "failed" }, controls: { $limit: 20 } });
// { data: [{ name: "report", state: "failed", runs: 1 }], count: 1 }
```

The third argument is your function. It returns the rows, or a promise of them. The table needs no [schema sync](/sync/).

## How it behaves {#rules}

- **Your function is called for every read, once.** The rows and the number of `findManyWithCount()` come from the same call. The next page is a new call, so a row can move between two pages.
- **It returns all rows.** Filter, order and page are applied afterwards. That is fine for some thousand rows. Keep the result for a moment yourself if it is expensive to get.
- **The table is read-only.** Every write throws `INVALID_QUERY`: `Table "jobs" is provider-backed (read-only); writes are not supported`.
- Fields that are not in the model are left out. The values are not checked, so return the types that the model promises.
- [Totals](/api/aggregation) and [filters by related rows](/api/related-filters) work too.

## Serve it with actions {#http}

A read-only controller serves the table, and an action does what a write would do:

```ts
// src/jobs.controller.ts
import {
  AsDbReadableController,
  DbAction,
  DbActionID,
  ReadableController,
} from "@atscript/moost-db";
import { Post } from "@moostjs/event-http";
import { jobs } from "./jobs-db.js";
import { scheduler } from "./scheduler.js";

@ReadableController(jobs)
export class JobsController extends AsDbReadableController {
  @Post("actions/run")
  @DbAction("run", { label: "Run now" })
  async run(@DbActionID() id: { name: string }) {
    await scheduler.run(id.name);
    return { message: "Started" };
  }
}
```

Search over HTTP works for fields with [`@db.column.searchable`](/search/fallback).

## Next steps

- [Serve a Table](/http/setup)
- [Actions](/http/actions)
- [Serve a Dictionary](/http/dictionaries): the values of a selection field, without a table
