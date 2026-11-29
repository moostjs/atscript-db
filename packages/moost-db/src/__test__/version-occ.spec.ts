import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import { DbError } from "@atscript/db";
import { HttpError } from "@moostjs/event-http";

import { AsDbController } from "../as-db.controller";
import { AsDbReadableController } from "../as-db-readable.controller";
import { createMockReadable } from "./test-utils";

// ── Mock table (mirrors as-db.controller.spec.ts shape) ─────────────────────

function deriveIdentifications(
  primaryKeys: readonly string[],
): Array<{ fields: readonly string[]; source: string }> {
  if (primaryKeys.length === 0) return [];
  return [{ fields: [...primaryKeys], source: "primaryKey" }];
}

function createMockTable(overrides: Record<string, any> = {}) {
  const mockValidator = {
    validate: vi.fn().mockReturnValue(true),
    errors: [],
  };
  const primaryKeys = overrides.primaryKeys ?? ["id"];
  const identifications = overrides.identifications ?? deriveIdentifications(primaryKeys);
  return createMockReadable({
    tableName: "users",
    type: {
      __is_atscript_annotated_type: true,
      type: { kind: "object", props: new Map(), propsPatterns: [], tags: new Set() },
      metadata: new Map(),
    },
    flatMap: new Map([
      ["", {} as any],
      ["id", {} as any],
      ["name", {} as any],
      ["version", {} as any],
    ]),
    primaryKeys,
    preferredId: primaryKeys,
    identifications,
    uniqueProps: new Set<string>(),
    indexes: new Map(),
    relations: new Map(),
    fieldDescriptors: [
      { path: "id", ignored: false, isIndexed: true },
      { path: "name", ignored: false, isIndexed: false },
      { path: "version", ignored: false, isIndexed: false },
    ],
    isView: false,
    versionColumn: "version" as string | undefined,
    isSearchable: vi.fn().mockReturnValue(false),
    isVectorSearchable: vi.fn().mockReturnValue(false),
    canFilterField: vi.fn().mockReturnValue(true),
    canSortField: vi.fn().mockReturnValue(true),
    getSearchIndexes: vi.fn().mockReturnValue([]),
    getValidator: vi.fn().mockReturnValue(mockValidator),
    resolveIdFilter: vi.fn().mockImplementation((id: unknown) => {
      if (id === null || typeof id !== "object") return { id };
      // Pick only PK fields — mirrors real `resolveIdFilter`'s PK extraction.
      const obj = id as Record<string, unknown>;
      const filter: Record<string, unknown> = {};
      for (const pk of primaryKeys) {
        if (obj[pk] !== undefined) filter[pk] = obj[pk];
      }
      return Object.keys(filter).length > 0 ? filter : null;
    }),
    findOne: vi.fn().mockResolvedValue(null),
    insertOne: vi.fn().mockResolvedValue({ insertedId: "1" }),
    insertMany: vi.fn().mockResolvedValue({ insertedCount: 0, insertedIds: [] }),
    replaceOne: vi.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1 }),
    updateOne: vi.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1 }),
    bulkReplace: vi.fn().mockResolvedValue({ matchedCount: 0, modifiedCount: 0 }),
    bulkUpdate: vi.fn().mockResolvedValue({ matchedCount: 0, modifiedCount: 0 }),
    deleteOne: vi.fn().mockResolvedValue({ deletedCount: 0 }),
    ...overrides,
  });
}

function createMockApp() {
  return {
    getLogger: vi.fn().mockReturnValue({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      log: vi.fn(),
      debug: vi.fn(),
    }),
  } as any;
}

function createController(tableOverrides: Record<string, any> = {}) {
  const table = createMockTable(tableOverrides);
  const app = createMockApp();
  const controller = new AsDbController(app, table);
  return { controller, table, app };
}

// Built-in write failures are THROWN as HttpError (since 0.1.128).
async function expectHttpError(p: Promise<unknown>, statusCode: number): Promise<HttpError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HttpError);
  expect((err as HttpError).body.statusCode).toBe(statusCode);
  return err as HttpError;
}

// ── Tests ────────────────────────────────────────────────────────────────

describe("AsDbController OCC integration", () => {
  // WHY: clients use `versionColumn` in `/meta` to decide whether to round-trip
  // the `version` field — without this pointer the auto-lift is invisible to
  // consumers and the whole feature would be undiscoverable from the wire.
  describe("GET /meta — versionColumn pointer", () => {
    it("includes versionColumn for versioned tables", async () => {
      const { controller } = createController();
      const meta = await controller.meta();
      expect(meta.versionColumn).toBe("version");
    });

    // WHY: non-versioned tables must look identical to today (backward compat).
    it("omits versionColumn for non-versioned tables", async () => {
      const { controller } = createController({ versionColumn: undefined });
      const meta = await controller.meta();
      expect(meta.versionColumn).toBeUndefined();
    });
  });

  // ── PATCH ────────────────────────────────────────────────────────────
  describe("PATCH / — auto-lift `version` → `$cas`", () => {
    let controller: AsDbController;
    let table: ReturnType<typeof createMockTable>;
    beforeEach(() => {
      const ctx = createController();
      controller = ctx.controller;
      table = ctx.table;
    });

    // WHY: happy path — the version round-trip + auto-lift must produce the
    // exact `$cas` shape the SDK validates, with `version` stripped from SET.
    it("strips version and lifts to $cas on matching update", async () => {
      table.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
      const result = await controller.update({ id: "u1", name: "Ada", version: 4 });
      expect(table.updateOne).toHaveBeenCalledWith({
        id: "u1",
        name: "Ada",
        $cas: { version: 4 },
      });
      expect(result).toEqual({ matchedCount: 1, modifiedCount: 1 });
    });

    // WHY: the load-bearing conflict signal — clients depend on `409 +
    // version_mismatch + currentVersion` to know they must re-fetch.
    it("returns 409 with version_mismatch when row exists but version is stale", async () => {
      table.updateOne.mockResolvedValue({ matchedCount: 0, modifiedCount: 0 });
      table.findOne.mockResolvedValue({ id: "u1", name: "Ada", version: 6 });
      const err = await expectHttpError(
        controller.update({ id: "u1", name: "Ada", version: 4 }),
        409,
      );
      const body = err.body as unknown as Record<string, unknown>;
      // NOTE: the Wooks `HttpError.body` getter forcibly stamps
      // `error: "Conflict"` from the canonical status text, overriding our
      // discriminator. We carry the proposal's `error: "version_mismatch"`
      // intent in `message` (and as an explicit `kind`). Clients pivot on
      // `kind`/`message` + `currentVersion`.
      expect(body.statusCode).toBe(409);
      expect(body.message).toBe("version_mismatch");
      expect(body.kind).toBe("version_mismatch");
      expect(body.currentVersion).toBe(6);
      expect(table.findOne).toHaveBeenCalledTimes(1);
      // The findOne uses the PK filter only — not the original payload.
      expect(table.findOne).toHaveBeenCalledWith(expect.objectContaining({ filter: { id: "u1" } }));
    });

    // WHY: §6.3 disambiguation — clients can't tell missing vs. stale from
    // `matchedCount === 0` alone, so the controller pays one `findOne` to
    // produce a meaningful HTTP status.
    it("returns 404 when row is missing on a CAS-protected update", async () => {
      table.updateOne.mockResolvedValue({ matchedCount: 0, modifiedCount: 0 });
      table.findOne.mockResolvedValue(null);
      await expectHttpError(controller.update({ id: "u1", name: "Ada", version: 4 }), 404);
    });

    // WHY: presence-based opt-out from §6.2 — clients that strip `version`
    // get last-write-wins (no `$cas` predicate, no extra `findOne` on 0-match).
    it("does NOT lift or disambiguate when version is absent (last-write-wins)", async () => {
      table.updateOne.mockResolvedValue({ matchedCount: 0, modifiedCount: 0 });
      const result = await controller.update({ id: "u1", name: "Ada" });
      expect(table.updateOne).toHaveBeenCalledWith({ id: "u1", name: "Ada" });
      const arg = table.updateOne.mock.calls[0]![0];
      expect(arg).not.toHaveProperty("$cas");
      expect(table.findOne).not.toHaveBeenCalled();
      // No CAS → result passes through verbatim, even with matchedCount === 0.
      expect(result).toEqual({ matchedCount: 0, modifiedCount: 0 });
    });

    // WHY (since 0.1.128): the SDK shape is accepted on the wire — a raw `$cas`
    // body is CAS-bearing, so a 0-match must disambiguate 404/409 too (it used
    // to answer 202 { 0, 0 }).
    it("raw $cas body: disambiguates to 409 on a stale version", async () => {
      table.updateOne.mockResolvedValue({ matchedCount: 0, modifiedCount: 0 });
      table.findOne.mockResolvedValue({ id: "u1", name: "Ada", version: 6 });
      const err = await expectHttpError(
        controller.update({ id: "u1", name: "Ada", $cas: { version: 3 } }),
        409,
      );
      expect((err.body as unknown as Record<string, unknown>).currentVersion).toBe(6);
      expect(table.updateOne).toHaveBeenCalledWith({ id: "u1", name: "Ada", $cas: { version: 3 } });
    });

    // WHY (since 0.1.128): a PK-only PATCH carrying a version is a real write —
    // the versioned touch. The controller passes it through; the SDK executes it.
    it("PK-only body with version is lifted to a $cas touch and passed through", async () => {
      table.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
      const result = await controller.update({ id: "u1", version: 4 });
      expect(table.updateOne).toHaveBeenCalledWith({ id: "u1", $cas: { version: 4 } });
      expect(result).toEqual({ matchedCount: 1, modifiedCount: 1 });
    });

    // WHY (review #5): `version` and `$cas` carrying different values is
    // ambiguous — 400 at `$cas` instead of silently overwriting the `$cas`.
    it("version + differing $cas → 400 at path $cas", async () => {
      const err = await expectHttpError(
        controller.update({ id: "u1", version: 4, $cas: { version: 3 } }),
        400,
      );
      expect((err.body as unknown as { errors: unknown }).errors).toEqual([
        {
          path: "$cas",
          code: "INVALID_QUERY",
          message: 'Ambiguous version: "version" and "$cas.version" differ',
        },
      ]);
      expect(table.updateOne).not.toHaveBeenCalled();
    });

    it("version + identical $cas → lifted once, no conflict", async () => {
      table.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
      await controller.update({ id: "u1", version: 4, $cas: { version: 4 } });
      expect(table.updateOne).toHaveBeenCalledWith({ id: "u1", $cas: { version: 4 } });
    });

    it("bulk: version + differing $cas → 400 at path [i].$cas", async () => {
      const err = await expectHttpError(
        controller.update([
          { id: "u1", version: 1 },
          { id: "u2", version: 2, $cas: { version: 9 } },
        ]),
        400,
      );
      expect((err.body as unknown as { errors: Array<{ path: string }> }).errors[0]!.path).toBe(
        "[1].$cas",
      );
      expect(table.bulkUpdate).not.toHaveBeenCalled();
    });

    // WHY: `versionColumn === undefined` must short-circuit the entire
    // auto-lift path — otherwise non-versioned tables would behave
    // differently when callers happened to include a `version` field.
    it("non-versioned table: version is treated as a regular SET field", async () => {
      const ctx = createController({ versionColumn: undefined });
      ctx.table.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
      await ctx.controller.update({ id: "u1", version: 5 });
      // Payload passes through unchanged; the SDK validator decides what to do
      // with `version` (likely reject as unknown column). The controller does
      // NOT inject `$cas` and does NOT run the disambiguation `findOne`.
      expect(ctx.table.updateOne).toHaveBeenCalledWith({ id: "u1", version: 5 });
      expect(ctx.table.findOne).not.toHaveBeenCalled();
    });
  });

  // ── PUT ──────────────────────────────────────────────────────────────
  describe("PUT / — replace path mirrors PATCH", () => {
    let controller: AsDbController;
    let table: ReturnType<typeof createMockTable>;
    beforeEach(() => {
      const ctx = createController();
      controller = ctx.controller;
      table = ctx.table;
    });

    // WHY: replace must behave identically to update for OCC (§9.2) — single
    // semantic across both verbs keeps clients simple.
    it("strips version and lifts to $cas on matching replace", async () => {
      table.replaceOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
      await controller.replace({ id: "u1", name: "Ada", version: 4 });
      expect(table.replaceOne).toHaveBeenCalledWith({
        id: "u1",
        name: "Ada",
        $cas: { version: 4 },
      });
    });

    // WHY: same load-bearing conflict signal as PATCH but on the replace verb.
    it("returns 409 with version_mismatch on stale replace", async () => {
      table.replaceOne.mockResolvedValue({ matchedCount: 0, modifiedCount: 0 });
      table.findOne.mockResolvedValue({ id: "u1", name: "Ada", version: 9 });
      const err = await expectHttpError(
        controller.replace({ id: "u1", name: "Ada", version: 4 }),
        409,
      );
      const body = err.body as unknown as Record<string, unknown>;
      expect(body.statusCode).toBe(409);
      expect(body.message).toBe("version_mismatch");
      expect(body.kind).toBe("version_mismatch");
      expect(body.currentVersion).toBe(9);
    });
  });

  // ── Bulk ────────────────────────────────────────────────────────────
  describe("PATCH / (array) — per-item auto-lift", () => {
    // WHY: per §6.4 bulk threads each item's version → its own `$cas`.
    // Per-item conflict disambiguation in the response body is deferred for
    // v1 (documented in code) — but the auto-lift itself must thread
    // correctly so the SDK applies the version predicate independently per
    // row.
    it("lifts version per item in array payload", async () => {
      const { controller, table } = createController();
      table.bulkUpdate.mockResolvedValue({ matchedCount: 2, modifiedCount: 2 });
      await controller.update([
        { id: "u1", name: "A", version: 1 },
        { id: "u2", name: "B", version: 2 },
        { id: "u3", name: "C" }, // no version → no $cas
      ]);
      const arg = table.bulkUpdate.mock.calls[0]![0];
      expect(arg).toEqual([
        { id: "u1", name: "A", $cas: { version: 1 } },
        { id: "u2", name: "B", $cas: { version: 2 } },
        { id: "u3", name: "C" },
      ]);
    });

    // WHY: aggregate response surfaces partial application — `modifiedCount <
    // matchedCount` (or both 0) is how callers detect bulk mismatches until
    // per-item disambiguation lands.
    it("returns aggregate { matchedCount, modifiedCount } from bulkUpdate", async () => {
      const { controller, table } = createController();
      table.bulkUpdate.mockResolvedValue({ matchedCount: 2, modifiedCount: 2 });
      const result = await controller.update([
        { id: "u1", name: "A", version: 1 },
        { id: "u2", name: "B", version: 2 },
        { id: "u3", name: "C", version: 99 }, // mismatched in real life
      ]);
      expect(result).toEqual({ matchedCount: 2, modifiedCount: 2 });
    });
  });
});

// ── Version token (since 0.1.196) ─────────────────────────────────────────
describe("AsDbController OCC with a version token (@db.column.version.token)", () => {
  function tokenController() {
    return createController({
      versionColumn: "etag",
      versionToken: true,
      flatMap: new Map([
        ["", {} as any],
        ["id", {} as any],
        ["name", {} as any],
        ["etag", {} as any],
      ]),
    });
  }

  it("PATCH lifts a string version to $cas", async () => {
    const { controller, table } = tokenController();
    await controller.update({ id: "u1", name: "Ada", etag: 'W/"7"' });
    expect(table.updateOne).toHaveBeenCalledWith({
      id: "u1",
      name: "Ada",
      $cas: { etag: 'W/"7"' },
    });
  });

  it("PUT and bulk PATCH lift per item", async () => {
    const { controller, table } = tokenController();
    await controller.replace({ id: "u1", name: "Ada", etag: "a" });
    expect(table.replaceOne).toHaveBeenCalledWith({ id: "u1", name: "Ada", $cas: { etag: "a" } });
    await controller.update([
      { id: "u1", etag: "a", name: "A" },
      { id: "u2", name: "B" },
    ]);
    expect(table.bulkUpdate.mock.calls[0]![0]).toEqual([
      { id: "u1", name: "A", $cas: { etag: "a" } },
      { id: "u2", name: "B" },
    ]);
  });

  it("a stale token answers 409 with the current token, same body shape", async () => {
    const { controller, table } = tokenController();
    table.updateOne.mockResolvedValue({ matchedCount: 0, modifiedCount: 0 });
    table.findOne.mockResolvedValue({ id: "u1", name: "Ada", etag: 'W/"9"' });
    const err = await expectHttpError(
      controller.update({ id: "u1", name: "Ada", etag: 'W/"7"' }),
      409,
    );
    expect(err.body).toMatchObject({
      statusCode: 409,
      message: "version_mismatch",
      code: "VERSION_MISMATCH",
      kind: "version_mismatch",
      params: { currentVersion: 'W/"9"' },
      currentVersion: 'W/"9"',
    });
  });

  it("an integer version column does not lift a string", async () => {
    const { controller, table } = createController();
    await controller.update({ id: "u1", version: "4" });
    expect(table.updateOne).toHaveBeenCalledWith({ id: "u1", version: "4" });
  });

  it("/meta's served type keeps db.column.version.token", () => {
    const { controller } = tokenController();
    const { processAnnotation } = (controller as any).getSerializeOptions();
    expect(processAnnotation({ key: "db.column.version.token", value: true })).toEqual({
      key: "db.column.version.token",
      value: true,
    });
  });
});

// A readable controller whose own write path (an action over a store behind
// an adapter) was refused as stale calls the same disambiguation (since 0.1.200).
describe("AsDbReadableController._disambiguateMismatch", () => {
  class StoreBacked extends AsDbReadableController {
    staleWrite(data: Record<string, unknown>) {
      return this._disambiguateMismatch(data, "version");
    }
  }

  it("an existing row → 409 VERSION_MISMATCH with its current version", async () => {
    const table = createMockTable();
    table.findOne.mockResolvedValue({ id: "u1", name: "Ada", version: 6 });
    const err = await new StoreBacked(createMockApp(), table).staleWrite({ id: "u1", version: 4 });
    expect(err).toBeInstanceOf(HttpError);
    expect(err.body).toMatchObject({
      statusCode: 409,
      code: "VERSION_MISMATCH",
      kind: "version_mismatch",
      params: { currentVersion: 6 },
      currentVersion: 6,
    });
    expect(table.findOne).toHaveBeenCalledWith(expect.objectContaining({ filter: { id: "u1" } }));
  });

  it("a missing row → the coded 404", async () => {
    const table = createMockTable();
    table.findOne.mockResolvedValue(null);
    const err = await new StoreBacked(createMockApp(), table).staleWrite({ id: "u1", version: 4 });
    expect(err.body).toMatchObject({ statusCode: 404, code: "NOT_FOUND", message: "Not found" });
  });

  it("reads the row the table's recordFilter targets; no identifying field → 404 without a read", async () => {
    const recordFilter = vi.fn((payload: Record<string, unknown>) => {
      if (payload.id === undefined) throw new DbError("NOT_FOUND", [{ path: "", message: "none" }]);
      return { id: payload.id };
    });
    const table = createMockTable({ recordFilter });
    table.findOne.mockResolvedValue({ id: "u1", version: 2 });
    const ctrl = new StoreBacked(createMockApp(), table);
    expect((await ctrl.staleWrite({ id: "u1", version: 1 })).body).toMatchObject({
      currentVersion: 2,
    });
    expect(table.findOne).toHaveBeenCalledWith(expect.objectContaining({ filter: { id: "u1" } }));
    table.findOne.mockClear();
    expect((await ctrl.staleWrite({ name: "Ada" })).body.statusCode).toBe(404);
    expect(table.findOne).not.toHaveBeenCalled();
  });
});
