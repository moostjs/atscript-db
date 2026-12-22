import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { AtscriptDbTable } from "../table/db-table";
import type { TDbInsertManyResult } from "../types";

import { MockAdapter, prepareFixtures } from "./test-utils";

/**
 * A transaction ends with its callback: work the callback started without
 * awaiting it runs its later statements outside — never on the ended
 * transaction, nor inside another caller's.
 */

let DefaultItem: any;

/** Records the transaction each insert ran in, and every BEGIN / COMMIT / ROLLBACK. */
class TxAdapter extends MockAdapter {
  readonly log: string[] = [];
  readonly seen: string[] = [];
  private _seq = 0;

  protected override async _beginTransaction(): Promise<unknown> {
    const id = `tx${++this._seq}`;
    this.log.push(`begin:${id}`);
    return id;
  }

  protected override async _commitTransaction(state: unknown): Promise<void> {
    this.log.push(`commit:${state as string}`);
  }

  protected override async _rollbackTransaction(state: unknown): Promise<void> {
    this.log.push(`rollback:${state as string}`);
  }

  override async insertMany(data: Array<Record<string, unknown>>): Promise<TDbInsertManyResult> {
    this.seen.push((this._getTransactionState() as string | undefined) ?? "none");
    return super.insertMany(data);
  }

  /** The path of an adapter that opens the transaction itself (MongoDB). */
  scoped<T>(state: unknown, fn: () => Promise<T>): Promise<T> {
    return this._runInTransactionContext(state, fn);
  }
}

/** A promise with its resolver: the test decides when the late work goes on. */
function gate(): { open: () => void; passed: Promise<void> } {
  let open!: () => void;
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { open, passed };
}

describe("work not awaited in withTransaction", () => {
  let adapter: TxAdapter;
  let table: AtscriptDbTable;
  const insert = (id: number) => table.insertOne({ id, name: `n${id}` } as any);

  beforeAll(async () => {
    await prepareFixtures();
    ({ DefaultItem } = await import("./fixtures/apply-defaults.as"));
  });

  beforeEach(() => {
    adapter = new TxAdapter();
    table = new AtscriptDbTable(DefaultItem, adapter);
  });

  it("a write after COMMIT runs on its own, also while another transaction is open", async () => {
    const late = gate();
    let background!: Promise<unknown>;
    await adapter.withTransaction(async () => {
      await insert(1);
      background = late.passed.then(() => insert(2));
    });
    await adapter
      .withTransaction(async () => {
        await insert(3);
        late.open();
        await background;
        throw new Error("the second transaction fails");
      })
      .catch(() => undefined);
    expect(adapter.seen).toEqual(["tx1", "tx2", "none"]);
    expect(adapter.log).toEqual(["begin:tx1", "commit:tx1", "begin:tx2", "rollback:tx2"]);
  });

  it("a write after ROLLBACK runs on its own", async () => {
    const late = gate();
    let background!: Promise<unknown>;
    await adapter
      .withTransaction(async () => {
        background = late.passed.then(() => insert(2));
        throw new Error("fails");
      })
      .catch(() => undefined);
    late.open();
    await background;
    expect(adapter.seen).toEqual(["none"]);
    expect(adapter.isInTransaction()).toBe(false);
  });

  it("a timer started inside opens a transaction of its own later", async () => {
    let tick!: Promise<unknown>;
    await adapter.withTransaction(async () => {
      tick = new Promise((resolve) => setTimeout(resolve, 5)).then(() => {
        expect(adapter.inTransactionScope()).toBe(false);
        return adapter.withTransaction(() => insert(2));
      });
    });
    await tick;
    expect(adapter.seen).toEqual(["tx2"]);
    expect(adapter.log).toEqual(["begin:tx1", "commit:tx1", "begin:tx2", "commit:tx2"]);
  });

  it("a write that starts while COMMIT is on its way does not reach its connection", async () => {
    const committing = gate();
    const committed = gate();
    const commit = (adapter as any)._commitTransaction.bind(adapter);
    (adapter as any)._commitTransaction = async (state: unknown) => {
      committing.open();
      await committed.passed;
      await commit(state);
    };
    let background!: Promise<unknown>;
    const tx = adapter.withTransaction(async () => {
      await insert(1);
      background = committing.passed.then(() => insert(2));
    });
    await committing.passed;
    await background;
    committed.open();
    await tx;
    expect(adapter.seen).toEqual(["tx1", "none"]);
  });

  it("an adapter that opens its transaction itself ends it the same way", async () => {
    const late = gate();
    let background!: Promise<unknown>;
    await adapter.scoped("session", async () => {
      await insert(1);
      background = late.passed.then(() => insert(2));
    });
    late.open();
    await background;
    expect(adapter.seen).toEqual(["session", "none"]);
  });

  it("a nested call ends nothing: after it, or its caught error, the outer transaction goes on", async () => {
    await adapter.withTransaction(async () => {
      await adapter.withTransaction(() => insert(1));
      await insert(2);
      await adapter
        .withTransaction(async () => {
          await insert(3);
          throw new Error("inner");
        })
        .catch(() => undefined);
      await insert(4);
    });
    expect(adapter.seen).toEqual(["tx1", "tx1", "tx1", "tx1"]);
    expect(adapter.log).toEqual(["begin:tx1", "commit:tx1"]);
  });
});

it("the default findManyWithCount sends one statement at a time in a transaction", async () => {
  let running = 0;
  let most = 0;
  const step = async <T>(result: T): Promise<T> => {
    most = Math.max(most, ++running);
    await new Promise((resolve) => setTimeout(resolve, 1));
    running--;
    return result;
  };
  class SlowAdapter extends TxAdapter {
    override findMany = () => step([{ id: 1 }]);
    override count = () => step(1);
  }
  const adapter = new SlowAdapter();
  const read = () => adapter.findManyWithCount({ filter: {}, controls: {} } as never);
  expect(await adapter.withTransaction(read)).toEqual({ data: [{ id: 1 }], count: 1 });
  expect(most).toBe(1);
  await read();
  expect(most).toBe(2);
});
