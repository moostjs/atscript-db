import { DbError } from "@atscript/db";
import { httpKind, type HttpError } from "@moostjs/event-http";
import { tryGetCurrent, type EventContext } from "@wooksjs/event-core";
import { defineInterceptor, Intercept, TInterceptorPriority } from "moost";

import { errorEnvelope, validatorErrorToHttp } from "./http-errors";
import { logServerFault } from "./server-fault";

export { badRequest, errorEnvelope } from "./http-errors";
export type { THttpErrorEntry } from "./http-errors";

const dbErrorCodeToStatus: Record<string, number> = {
  CONFLICT: 409,
  // touchMany: a key's row is stale or missing — the caller's view is out of
  // date, the same verdict a `$cas` mismatch gets.
  CAS_MISMATCH: 409,
  // SQLite transaction-gate waiter timed out (`transactionWaitTimeoutMs`) —
  // the store is busy, not the request malformed.
  TX_WAIT_TIMEOUT: 503,
  // The DbSpace was closed (shutdown in progress) — the store is unavailable.
  SPACE_CLOSED: 503,
  // Row-lock contention (deadlock victim / lock wait timeout): transient —
  // retrying the request may succeed.
  DEADLOCK: 503,
  LOCK_TIMEOUT: 503,
  SERIALIZATION_FAILURE: 503,
  // The engine cannot resolve a calendar bucket's time zone (e.g. MySQL time
  // zone tables not loaded) — a store-configuration condition, not a bad
  // request. (`BUCKET_NOT_SUPPORTED` stays 400, like `GEO_NOT_SUPPORTED`.)
  BUCKET_TZ_UNAVAILABLE: 501,
  // The adapter cannot lock rows on read / run the requested isolation level
  // (e.g. MongoDB) — a capability gap of the store, not a bad request.
  LOCK_NOT_SUPPORTED: 501,
  ISOLATION_NOT_SUPPORTED: 501,
  // The store behind the adapter failed, timed out or throttled the call
  // (since 0.1.197) — gateway answers: the fault lies upstream of this
  // server. A throttled call may name its wait in `params.retryAfter`.
  STORE_FAILED: 502,
  STORE_TIMEOUT: 504,
  STORE_THROTTLED: 429,
};

/**
 * `DbError` codes whose entries left without a code carry the error's, so a
 * translator never receives the bare English sentence (see {@link dbErrorToHttp}).
 */
const ENTRY_CODE_FALLBACK: ReadonlySet<string> = new Set([
  "INVALID_QUERY", // since 0.1.175
  // since 0.1.196 — answered the default 400: the request can avoid what the
  // adapter cannot perform
  "NOT_SUPPORTED",
  // since 0.1.197
  "STORE_FAILED",
  "STORE_TIMEOUT",
  "STORE_THROTTLED",
  // since 0.1.213 — a field-level 400 like a validation error: each entry
  // names its field (`path`, `params.field`) and the write (`params.write`)
  "FIELD_NOT_WRITABLE",
]);

/**
 * The HTTP answer of a `DbError` — what a request gets when the core throws it.
 * A permission layer answering "like the core would" builds the same `DbError`
 * and returns this, so the two answers cannot drift apart. Pure: the
 * `Retry-After` header of a `STORE_THROTTLED` 429 (since 0.1.197) is set by
 * the validation interceptor, not here.
 */
export function dbErrorToHttp(error: DbError): HttpError {
  // The engine text an entry keeps in `details` stays server-side (since 0.1.165).
  const fallback = ENTRY_CODE_FALLBACK.has(error.code) ? error.code : undefined;
  const errors = error.errors.map(({ path, message, code = fallback, params }) => ({
    path,
    message,
    ...(code === undefined ? {} : { code }),
    ...(params === undefined ? {} : { params }),
  }));
  // A nested `withTransaction` that fails its `join` check is a fault of the
  // server's code (the outermost call opened the transaction at another level,
  // or at none) — no request can fix it, although the core codes the error
  // `INVALID_QUERY`. Answered 500 under the entry's code (since 0.1.179; 400
  // `INVALID_QUERY` before).
  const [first] = errors;
  if (error.code === "INVALID_QUERY" && first?.code === "ISOLATION_MISMATCH") {
    return errorEnvelope(500, error.message, errors, first.code, first.params);
  }
  return errorEnvelope(dbErrorCodeToStatus[error.code] ?? 400, error.message, errors, error.code);
}

function transformValidationError(error: unknown, reply: (response: unknown) => void) {
  const validation = validatorErrorToHttp(error);
  if (validation) {
    reply(validation);
  } else if (error instanceof DbError) {
    const http = dbErrorToHttp(error);
    const status: number = http.body.statusCode;
    // No event on a direct call of the hook: nothing to log to or set a header on.
    const ctx = tryGetCurrent();
    if (ctx) {
      // An `HttpError` reply is not logged by the HTTP layer — without this
      // line a 5xx would leave no trace.
      logServerFault(ctx, error, status);
      if (status === 429) setRetryAfter(ctx, error.errors[0]?.params?.retryAfter);
    }
    reply(http);
  }
}

/** `Retry-After` of a throttled answer, when its entry names a wait (seconds). */
function setRetryAfter(ctx: EventContext, seconds: unknown): void {
  if (typeof seconds !== "number" || seconds <= 0) return;
  // Whole seconds; a value too large to print as digits is no valid header.
  const whole = Math.ceil(seconds);
  if (!Number.isSafeInteger(whole)) return;
  // Headers set before an error reply are kept (only representation and
  // caching headers are replaced).
  if (ctx.has(httpKind.keys.response)) {
    ctx.get(httpKind.keys.response)?.setHeader("retry-after", String(whole));
  }
}

export const validationErrorTransform = () =>
  defineInterceptor(
    {
      error: transformValidationError,
    },
    // Priority MUST be BEFORE_ALL so this interceptor's `error` callback is
    // registered before any higher-priority interceptor's `before` runs (and
    // potentially throws ValidatorError). Stack-order is by design: a throw
    // at priority N skips registration of error handlers at priority > N.
    TInterceptorPriority.BEFORE_ALL,
  );

export const UseValidationErrorTransform = () => Intercept(validationErrorTransform());
