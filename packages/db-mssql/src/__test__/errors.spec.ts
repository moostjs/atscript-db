import { describe, it, expect } from "vite-plus/test";
import { DbError } from "@atscript/db";

import { MssqlDriverError } from "../driver/driver-error";
import { mapWriteError, mssqlContention, mssqlRuleViolation } from "../errors";

// Messages as SQL Server 2022 / 2025 report them.
const err = (number: number, message: string) =>
  new MssqlDriverError(message, { number, code: "EREQUEST" });

const fkByName = new Map<string, readonly string[]>([["FK_kid_pid", ["pid"]]]);

function mapped(error: unknown): DbError {
  try {
    mapWriteError(error, { fkByName });
  } catch (thrown) {
    return thrown as DbError;
  }
  throw new Error("mapWriteError returned");
}

describe("mapWriteError", () => {
  it("2627 on the primary key: CONFLICT, primaryKey", () => {
    const e = mapped(
      err(
        2627,
        "Violation of PRIMARY KEY constraint 'PK__par__3213E83F'. Cannot insert duplicate key in object 'app.par'. The duplicate key value is (1).",
      ),
    );
    expect(e.code).toBe("CONFLICT");
    expect(e.hint).toEqual({ primaryKey: true });
  });

  it("2627 on a UNIQUE constraint: CONFLICT with its name", () => {
    const e = mapped(
      err(
        2627,
        "Violation of UNIQUE KEY constraint 'UQ_par_code'. Cannot insert duplicate key in object 'app.par'. The duplicate key value is (it's).",
      ),
    );
    expect(e.code).toBe("CONFLICT");
    expect(e.hint).toEqual({ name: "UQ_par_code" });
  });

  it("2601 on a unique index: CONFLICT with the index name", () => {
    const e = mapped(
      err(
        2601,
        "Cannot insert duplicate key row in object 'app.par' with unique index 'atscript__par_e'. The duplicate key value is (e1).",
      ),
    );
    expect(e.code).toBe("CONFLICT");
    expect(e.hint).toEqual({ name: "atscript__par_e" });
  });

  it("547 FOREIGN KEY: a child names no parent; the columns from the constraint name", () => {
    for (const message of [
      'The INSERT statement conflicted with the FOREIGN KEY constraint "FK_kid_pid". The conflict occurred in database "probe_sem", table "app.par", column \'id\'.',
      'The UPDATE statement conflicted with the FOREIGN KEY SAME TABLE constraint "FK_kid_pid". The conflict occurred in database "probe_sem", table "app.kid", column \'id\'.',
    ]) {
      const e = mapped(err(547, message));
      expect(e.code).toBe("FK_VIOLATION");
      expect(e.hint).toEqual({ name: "FK_kid_pid", columns: ["pid"] });
    }
  });

  it("547 REFERENCE: a parent still referenced; the referencing table without its schema", () => {
    for (const message of [
      'The DELETE statement conflicted with the REFERENCE constraint "FK_kid_pid". The conflict occurred in database "probe_sem", table "app.kid", column \'pid\'.',
      'The DELETE statement conflicted with the SAME TABLE REFERENCE constraint "FK_kid_pid". The conflict occurred in database "probe_sem", table "dbo.kid", column \'pid\'.',
    ]) {
      const e = mapped(err(547, message));
      expect(e.code).toBe("FK_VIOLATION");
      expect(e.hint).toEqual({ referencedBy: "kid" });
    }
  });

  it("547 CHECK: RULE_VIOLATION with the server's text and the constraint's name", () => {
    const message =
      'The INSERT statement conflicted with the CHECK constraint "CK_par_n". The conflict occurred in database "probe_sem", table "app.par", column \'n\'.';
    const cause = err(547, message);
    const e = mapped(cause);
    expect(e).toMatchObject({ code: "RULE_VIOLATION", message, cause });
    expect(e.errors).toEqual([{ path: "", message, params: { constraint: "CK_par_n" } }]);
  });

  it.each([50000, 50001, 2147483647])(
    "a trigger's THROW / RAISERROR (%i): RULE_VIOLATION with its own text",
    (n) => {
      const cause = err(n, "rv:negative");
      const e = mapped(cause);
      expect(e).toMatchObject({ code: "RULE_VIOLATION", message: "rv:negative", cause });
      expect(e.errors).toEqual([{ path: "", message: "rv:negative" }]);
    },
  );

  it.each([
    [3609, "The transaction ended in the trigger. The batch has been aborted."],
    [
      3616,
      "An error was raised during trigger execution. The batch has been aborted and the user transaction, if any, has been rolled back.",
    ],
  ])(
    "%i, a trigger ended the transaction without an error of its own: RULE_VIOLATION",
    (n, message) => {
      expect(mapped(err(n, message))).toMatchObject({ code: "RULE_VIOLATION", message });
    },
  );

  it("515: INVALID_QUERY at the column", () => {
    const message =
      "Cannot insert the value NULL into column 'code', table 'probe_sem.app.par'; column does not allow nulls. INSERT fails.";
    const e = mapped(err(515, message));
    expect(e.code).toBe("INVALID_QUERY");
    expect(e.errors[0]).toMatchObject({ path: "code", message });
  });

  it.each([8003, 10738])("%i: too many values in one statement", (n) => {
    expect(mapped(err(n, "…")).errors[0]!.message).toBe(
      "Too many values in one statement: SQL Server takes at most 2,100 parameters",
    );
  });

  it("1946: a key value over the index's byte limit", () => {
    expect(
      mapped(err(1946, "Operation failed. The index entry of length 1020 bytes …")).errors[0]!
        .message,
    ).toBe("Value too long for a key");
  });

  it("a refused value goes through the dialect", () => {
    expect(mapped(err(2628, "String or binary data would be truncated …")).message).toBe(
      "Value too long: String or binary data would be truncated …",
    );
  });

  it("contention is retryable", () => {
    expect(mapped(err(1205, "deadlocked")).code).toBe("DEADLOCK");
  });

  it("anything else is rethrown as is", () => {
    const other = err(208, "Invalid object name 't'.");
    expect(mapped(other)).toBe(other);
    const plain = new Error("bug");
    expect(mapped(plain)).toBe(plain);
  });
});

describe("mssqlRuleViolation", () => {
  it("only a rule's refusal", () => {
    expect(mssqlRuleViolation(err(50000, "rv"))?.code).toBe("RULE_VIOLATION");
    expect(
      mssqlRuleViolation(
        err(547, 'The INSERT statement conflicted with the FOREIGN KEY constraint "FK_kid_pid".'),
      ),
    ).toBeUndefined();
    for (const other of [err(2627, "dup"), err(1205, "deadlocked"), new Error("bug"), undefined]) {
      expect(mssqlRuleViolation(other)).toBeUndefined();
    }
  });
});

describe("mssqlContention", () => {
  it.each([
    [1205, "DEADLOCK"],
    [1222, "LOCK_TIMEOUT"],
    [3960, "SERIALIZATION_FAILURE"],
  ] as const)("%i → %s (retryable), the driver error as cause", (n, code) => {
    const cause = err(n, "server text");
    const e = mssqlContention(cause) as DbError;
    expect(e).toBeInstanceOf(DbError);
    expect(e.code).toBe(code);
    expect(e.retryable).toBe(true);
    expect(e.message).toBe("server text");
    expect(e.cause).toBe(cause);
  });

  it("other errors as they are", () => {
    const other = err(2627, "dup");
    expect(mssqlContention(other)).toBe(other);
    expect(mssqlContention(undefined)).toBeUndefined();
  });
});
