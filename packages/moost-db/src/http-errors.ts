import type { TDbVersion } from "@atscript/db";
import { ValidatorError } from "@atscript/typescript/utils";
import { HttpError } from "@moostjs/event-http";
import { registerMessages } from "moost";

import type { TCapabilityVerdict } from "./meta/field-capabilities";

/**
 * moost-db's own code-keyed English templates, registered
 * with moost's `registerMessages` on import: `MoostHttp` translates an error
 * body by its `code`, and a translated `/meta` serves the templates as
 * `$i18n`.
 *
 * - `NOT_FOUND` — every 404 moost-db answers: a missing row, a row outside
 *   the caller's scope (the same answer on purpose), an unknown or refused
 *   form, an unknown delegated action. Neutral text: other libraries (e.g.
 *   a permission layer) answer their 404s with the same id.
 *
 * Every 400 / 403 / 409 moost-db answers is coded too — the
 * envelope's top-level `code` / `params` and each `errors` entry's. The
 * English `message` stays the detailed sentence (with its hints); the
 * template is the wording a translator starts from. `params`:
 *
 * - `UNKNOWN_FIELD` `{ field }` — a path that does not exist or the caller
 *   cannot see (the two answer alike);
 * - `UNKNOWN_RELATION` `{ relation }` — a `$with` relation, likewise;
 * - `NOT_A_RELATION` `{ field }` — `$some` / `$none` on a field that is
 *   no navigation relation;
 * - `NAVIGATION_PATH` `{ field, op }` — a navigation property used as a
 *   column (load it with `$with`, filter it with `$some`);
 * - `FIELD_NOT_PERMITTED` `{ field, op }` — the field exists but may not be
 *   used in that position (no `@db.column.filterable` / `sortable`, the
 *   adapter cannot, …);
 * - `FIELD_HOST_COMPUTED` `{ field, op }` — a view's `@db.compute.host` field
 *   outside `$select`;
 * - `FIELD_NESTED_OBJECT` `{ field, op }` — a nested object where a leaf is
 *   needed;
 * - `FIELD_IN_JSON` `{ field, column, op }` — a path inside a JSON-stored
 *   column the adapter cannot address;
 * - `FIELD_ENCRYPTED` `{ field, op }` — an `@db.encrypted` field (or a path
 *   inside one);
 * - `FIELD_WRITE_ONLY` `{ field, op }` — a `@db.writeOnly` field read back;
 * - `FIELD_OP_UNREADABLE` `{ field }` — a `PATCH` with `$inc` / `$dec` /
 *   `$mul` on a field that has a limit and that the caller cannot read;
 * - `RELATION_NOT_FILTERABLE` `{ relation }` — `$some` / `$none` on a
 *   relation without `@db.rel.filterable` (or whose table is unavailable);
 * - `EXPECTED_OBJECT` — a write body (or one of its rows) is not an object;
 * - `VERSION_MISMATCH` `{ currentVersion }` — the 409 of a stale `$cas` /
 *   `If-Match` write (the body keeps `kind: "version_mismatch"`);
 * - `ACTION_FORBIDDEN` `{ action }` — the 403 of a refused action;
 * - `ACTION_DISABLED` `{ action }` — the 409 of a `disabled` rule that gave no
 *   reason, on the body only (see `ActionDisabledErrorBody`);
 * - `ISOLATION_MISMATCH` `{ requested, open, join }` — the 500 of a nested
 *   `withTransaction` the open transaction does not satisfy: a fault of the
 *   server's code, not of the request. `open` is `null` when there is no level to compare, so the
 *   template names `{requested}` only;
 * - `NOT_SUPPORTED` — the core's code for what the adapter cannot perform
 *   when no more specific code exists; the English message
 *   names the capability, no `params`;
 * - `INSERT_ONLY` — a write a `@db.mongo.timeseries` or `@db.table.appendOnly`
 *   table does not take: its rows are inserted and read, never updated,
 *   replaced or removed by a request; the English message says which rule, no
 *   `params`;
 * - `SCHEMA_MISMATCH` — the 500 of a table under whose name something else is
 *   stored: a fault of the deployment (schema sync puts it right). The details
 *   are in the server's log only, no `params`;
 * - `INVALID_QUERY` — every other malformed request (bad query string,
 *   unsupported control or combination, unknown search index, …). Also the
 *   top-level code of the core's query errors, whose entries carry the
 *   field codes above.
 *
 * The answers to a failing backing store are coded too — the
 * adapter's `DbError` code, on the envelope and on each entry without one of
 * its own. The English `message` is the adapter's; entry `params` pass through:
 *
 * - `STORE_FAILED` — the 502 of a store that failed to answer, could not be
 *   reached or refused the adapter's access;
 * - `STORE_TIMEOUT` — the 504 of a store that did not answer in time;
 * - `STORE_THROTTLED` — the 429 of a store that refused the call for its
 *   rate limits (`Retry-After` when the entry names `retryAfter` seconds).
 *
 * The codes of an action request, on the body only, no `params`:
 *
 * - `TARGET_INVALID` / `TARGET_TOO_LARGE` / `TARGET_CHANGED` — a refused
 *   query target (see `ActionTargetError`);
 * - `ACTION_TABLE_NOT_BOUND` — the 500 of an action whose controller names no
 *   table: a fault of the server's code.
 *
 * The other codes of a `DbError` are the core's: `DB_ERROR_MESSAGES`.
 */
export const MOOST_DB_MESSAGES = {
  NOT_FOUND: "Not found",
  UNKNOWN_FIELD: 'Unknown field "{field}"',
  UNKNOWN_RELATION: 'Unknown relation "{relation}"',
  NOT_A_RELATION: '"{field}" is not a relation',
  NAVIGATION_PATH: '"{field}" is a navigation property — load it with $with',
  FIELD_NOT_PERMITTED: 'Field "{field}" is not permitted here',
  FIELD_HOST_COMPUTED: 'Field "{field}" is computed by the host after the read',
  FIELD_NESTED_OBJECT: '"{field}" is a nested object — use one of its fields',
  FIELD_IN_JSON: '"{field}" is inside JSON-stored field "{column}"',
  FIELD_ENCRYPTED: 'Field "{field}" is encrypted',
  FIELD_WRITE_ONLY: 'Field "{field}" is write-only',
  FIELD_OP_UNREADABLE:
    '$inc, $dec and $mul are not permitted on "{field}": it has a limit and cannot be read',
  RELATION_NOT_FILTERABLE: 'Filtering by related "{relation}" rows is not permitted',
  EXPECTED_OBJECT: "Expected an object",
  VERSION_MISMATCH: "The record was changed by someone else",
  ACTION_FORBIDDEN: 'Action "{action}" is not allowed',
  ACTION_DISABLED: 'Action "{action}" is disabled',
  ISOLATION_MISMATCH:
    'The open transaction does not satisfy isolation "{requested}" — set the level on the outermost call',
  NOT_SUPPORTED: "Not supported by this data source",
  INSERT_ONLY: "Rows of this data source cannot be changed like this",
  SCHEMA_MISMATCH: "The stored data does not match this data source",
  INVALID_QUERY: "Invalid query",
  STORE_FAILED: "The data store failed to answer",
  STORE_TIMEOUT: "The data store did not answer in time",
  STORE_THROTTLED: "The data store is busy — try again later",
  TARGET_INVALID: "The query cannot select the rows of this action",
  TARGET_TOO_LARGE: "The query matches too many rows",
  TARGET_CHANGED: "The query now matches a different number of rows",
  ACTION_TABLE_NOT_BOUND: "Internal server error",
} as const;

/** A code of {@link MOOST_DB_MESSAGES}. */
export type TMoostDbErrorCode = keyof typeof MOOST_DB_MESSAGES;

registerMessages(MOOST_DB_MESSAGES);

/**
 * The 404 every moost-db endpoint answers:
 * `{ statusCode: 404, code: "NOT_FOUND", message: "Not found" }`. A row that
 * is missing and a row outside the caller's scope answer these same bytes,
 * so a permission layer refusing a row should throw this too.
 */
export function notFoundError(): HttpError {
  return new HttpError(404, { message: MOOST_DB_MESSAGES.NOT_FOUND, code: "NOT_FOUND" });
}

/**
 * The 409 a stale `$cas` / `If-Match` write answers:
 * `{ statusCode: 409, code: "VERSION_MISMATCH", message: "version_mismatch",
 * params: { currentVersion }, kind: "version_mismatch", currentVersion }` —
 * db-client turns it into a `VersionMismatchError` carrying `currentVersion`.
 *
 * Throw it from a custom write path (or a controller over an adapter-backed
 * table) whose store refused a stale precondition: read the row again — gone
 * → {@link notFoundError}, present → this, with the row's current version (a
 * string on a `@db.column.version.token` table).
 */
export function versionMismatchError(currentVersion: TDbVersion): HttpError {
  // Wooks' `HttpError.body` sets `error` to the status text ("Conflict"), so
  // the proposal's `error: "version_mismatch"` travels as `message` / `kind`;
  // clients discriminate on `code` (`kind` is kept for older clients).
  return new HttpError(409, {
    message: "version_mismatch",
    statusCode: 409,
    code: "VERSION_MISMATCH",
    params: { currentVersion },
    kind: "version_mismatch",
    currentVersion,
  });
}

/** One entry of the structured error envelope's `errors` array. */
export interface THttpErrorEntry {
  path: string;
  message: string;
  /**
   * Machine-readable reason of the entry — a `DbError`
   * entry's code (`UNIQUE`, `FK_MISSING`, `FK_RESTRICT`).
   */
  code?: string;
  /** Values the message names, for translating it. */
  params?: Record<string, unknown>;
  /**
   * The message is your own text, not one of the library's: a translator
   * looks it up by its text, never by `code` (moost reads it).
   */
  custom?: boolean;
}

/**
 * The message of a two-level aggregate (`$from`) an endpoint does not take
 * (internal — not exported from the package).
 */
export const NESTED_NOT_SUPPORTED_MESSAGE =
  "Two-level aggregates ($from) are not supported on this endpoint";

/**
 * The structured error envelope every `moost-db` rejection uses:
 * `{ message, statusCode, errors: [{ path, message }] }`
 * — the same shape the validation interceptor renders for `ValidatorError` /
 * `DbError`, so clients parse one format. A `DbError` adds its `code` and
 * each entry's `code` / `params`; `params`
 * are the top-level message's.
 */
export function errorEnvelope(
  statusCode: number,
  message: string,
  errors: THttpErrorEntry[],
  code?: string,
  params?: Record<string, unknown>,
): HttpError {
  return new HttpError(statusCode as ConstructorParameters<typeof HttpError>[0], {
    message,
    statusCode,
    ...(code === undefined ? {} : { code }),
    ...(params === undefined ? {} : { params }),
    errors,
  });
}

/** Options of {@link badRequest}. */
export interface TBadRequestOptions {
  /** Values the message names (`{ field }`, …), on the entry and the envelope. */
  params?: Record<string, unknown>;
  /** The envelope's top-level message (defaults to `message`). */
  top?: string;
}

/**
 * A 400 with a single `errors` entry: `path` names the offending logical
 * path / body position, `message` the reason, `code` (required — see
 * {@link MOOST_DB_MESSAGES}) the machine-readable reason, set
 * on the entry and as the envelope's top-level `code` (with `params`), so a
 * translator never has to match the English text.
 */
export function badRequest(
  path: string,
  message: string,
  code: TMoostDbErrorCode | (string & {}),
  { params, top = message }: TBadRequestOptions = {},
): HttpError {
  const entry: THttpErrorEntry = { path, message, code };
  if (params !== undefined) entry.params = params;
  return errorEnvelope(400, top, [entry], code, params);
}

/** `INVALID_QUERY` {@link badRequest} — a malformed request without a more specific code. */
export function invalidQuery(path: string, message: string): HttpError {
  return badRequest(path, message, "INVALID_QUERY");
}

/**
 * The 400 for a refusal text an application chose (a `validateControls` /
 * `validateInsights` override): the entry is marked `custom` and the envelope
 * has no top-level `code`, so moost's translator looks the text up as it is.
 * The entry keeps
 * `INVALID_QUERY` for clients.
 */
function controlsRefusal(message: string, path = ""): HttpError {
  return errorEnvelope(400, message, [{ path, message, code: "INVALID_QUERY", custom: true }]);
}

/** The control behind each refusal a controller's own `validateControls` returned. */
const refusedControls = new WeakMap<object, THttpErrorEntry>();

/**
 * `validateControls`' own refusal of the control at `path` (its string
 * contract), remembered so {@link controlsError} can render the coded envelope.
 * @internal
 */
export function refuseControl(controls: object, path: string, message: string): string {
  refusedControls.set(controls, { path, message });
  return message;
}

/**
 * The 400 for the message `validateControls` returned: `INVALID_QUERY` naming
 * the control when it is the controller's own {@link refuseControl} (an
 * override passing `super`'s answer through included), else the text an
 * override chose ({@link controlsRefusal}).
 * @internal
 */
export function controlsError(controls: object, message: string, path = ""): HttpError {
  const own = refusedControls.get(controls);
  return own?.message === message
    ? invalidQuery(own.path, message)
    : controlsRefusal(message, path);
}

/**
 * The 400 of a path the request cannot reach — nonexistent, or hidden by
 * `hasField` (the two answer alike): `Unknown field "<path>"`, code
 * `UNKNOWN_FIELD` with `{ field }`. A permission layer that refuses a field
 * itself should throw this.
 */
export function unknownFieldError(path: string): HttpError {
  return badRequest(path, unknownFieldMessage(path), "UNKNOWN_FIELD", { params: { field: path } });
}

/** The English text of {@link unknownFieldError}. */
export function unknownFieldMessage(path: string): string {
  return `Unknown field "${path}"`;
}

/** The 400 of a capability verdict (its `code` / `params` included). */
export function verdictError(verdict: TCapabilityVerdict): HttpError {
  return badRequest(verdict.path, verdict.message, verdict.code, { params: verdict.params });
}

/**
 * The 400 of a `$with` relation the request cannot reach — nonexistent, or
 * hidden by `hasField` (the two answer alike): `Unknown relation "<name>"`,
 * the envelope message listing `visible` (the relations the caller CAN
 * load at that level). The single source of this wording — a permission
 * layer that rejects a relation itself should throw this.
 */
export function unknownRelationError(name: string, visible: readonly string[]): HttpError {
  return badRequest("$with", `Unknown relation "${name}"`, "UNKNOWN_RELATION", {
    params: { relation: name },
    top: `Unknown relation "${name}" in $with. Available relations: ${visible.join(", ") || "(none)"}`,
  });
}

/** The path behind each `Unknown field` message a controller's `validateInsights` returned. */
const insightPaths = new WeakMap<Map<string, unknown>, THttpErrorEntry>();

/**
 * `validateInsights`' refusal of `path` (its string contract): the
 * `Unknown field "<path>"` message, remembered with its path so
 * {@link insightError} can render the envelope.
 */
export function unknownInsight(insights: Map<string, unknown>, path: string): string {
  const message = unknownFieldMessage(path);
  insightPaths.set(insights, { path, message });
  return message;
}

/**
 * The 400 for the message `validateInsights` returned: `UNKNOWN_FIELD` when
 * it is the controller's own {@link unknownInsight} refusal (an override
 * passing `super`'s answer through included), else the message an override
 * chose, as a `custom` entry without a top-level code — a translator finds it
 * by its text.
 */
export function insightError(insights: Map<string, unknown>, message: string): HttpError {
  const entry = insightPaths.get(insights);
  return entry?.message === message ? unknownFieldError(entry.path) : controlsRefusal(message);
}

/**
 * A malformed action request (its body or `ids`) as a `ValidatorError` whose
 * entries are coded; {@link validatorErrorToHttp} codes the envelope too.
 * @internal
 */
export function invalidRequest(errors: ValidatorError["errors"]): ValidatorError {
  return new ValidatorError(errors.map((entry) => ({ ...entry, code: "INVALID_QUERY" })));
}

/**
 * `http` with the error it answers as its `cause`, for the log. Not enumerable, as in
 * `new Error(message, { cause })`: `JSON.stringify(http)` must not tell what the answer hides.
 * @internal
 */
export function withCause(http: HttpError, cause: Error): HttpError {
  return Object.defineProperty(http, "cause", { value: cause, configurable: true, writable: true });
}

/**
 * The HTTP answer (`400`) of a `ValidatorError`, as a controller gives it; `undefined` for any
 * other error. `dbErrorToHttp()` is the same for a `DbError`. `error` is the answer's `cause`.
 */
export function validatorErrorToHttp(error: unknown): HttpError | undefined {
  if (!(error instanceof ValidatorError)) return undefined;
  const code = error.errors[0]?.code === "INVALID_QUERY" ? "INVALID_QUERY" : undefined;
  return withCause(errorEnvelope(400, error.message, error.errors, code), error);
}
