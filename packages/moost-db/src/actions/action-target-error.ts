import { DbError, type TDbActionTargetSummary } from "@atscript/db";
import { HttpError } from "@moostjs/event-http";

import { validatorErrorToHttp } from "../http-errors";
import { dbErrorToHttp } from "../validation-interceptor";

/**
 * Why a query-targeted action request was refused:
 *
 * - `TARGET_INVALID` (400) — malformed `query` (unknown key, a control other
 *   than `$search` / `$index`, `ids` and `query` together, an action that
 *   accepts no query target);
 * - `TARGET_TOO_LARGE` (400) — more rows match than the cap (`cap`);
 * - `TARGET_CHANGED` (409) — the match count differs from `expectCount`
 *   (`matched` carries the current count).
 *
 * @since 0.1.147
 */
export type TActionTargetErrorCode = "TARGET_INVALID" | "TARGET_TOO_LARGE" | "TARGET_CHANGED";

/**
 * Wire body of {@link ActionTargetError} — the moost `ServerError` envelope
 * plus the `name` discriminator `@atscript/db-client` maps to its typed error.
 *
 * @since 0.1.147
 */
export interface ActionTargetErrorBody {
  name: "ActionTargetError";
  message: string;
  statusCode: 400 | 409;
  code: TActionTargetErrorCode;
  action: string;
  /** `TARGET_CHANGED`: the current match count. */
  matched?: number;
  /** `TARGET_TOO_LARGE`: the most rows one request may target. */
  cap?: number;
}

/**
 * A refused query target (400 / 409) — see {@link TActionTargetErrorCode}.
 *
 * @since 0.1.147
 */
export class ActionTargetError extends HttpError<ActionTargetErrorBody> {
  override name = "ActionTargetError";

  constructor(
    code: TActionTargetErrorCode,
    action: string,
    message: string,
    extra: { matched?: number; cap?: number } = {},
  ) {
    const statusCode = code === "TARGET_CHANGED" ? 409 : 400;
    super(statusCode, { name: "ActionTargetError", message, statusCode, code, action, ...extra });
  }
}

/** `TARGET_INVALID` for `action`. */
export function targetInvalid(action: string, message: string): ActionTargetError {
  return new ActionTargetError("TARGET_INVALID", action, message);
}

/** One `failed` entry of a target summary. */
export type TFailedRow = TDbActionTargetSummary["failed"][number];

/** The fields of a `failed` entry an error fills — all but `id`. */
export type TErrorFailure = Omit<Extract<TFailedRow, { status: number }>, "id">;

/**
 * What a request failing with `error` would answer (since 0.1.200), as a
 * `failed` entry's `reason` (the message, untranslated), `status` and
 * `code`: an `HttpError`'s own status, body message and body `code`; a
 * `DbError`'s or validation error's as the validation interceptor renders it
 * (since 0.1.180 — a unique-index conflict is 409, contention 503; both were
 * 500 before); anything else — any other `Error`, even one carrying a `body`
 * of its own (a client error relaying a remote answer) — 500 with its
 * message, exactly as the HTTP layer answers it. `aborted` of a run takes
 * its `status` and `reason`.
 */
export function errorEntry(error: unknown): TErrorFailure {
  const http =
    error instanceof DbError ? dbErrorToHttp(error) : (validatorErrorToHttp(error) ?? error);
  if (!(http instanceof HttpError)) {
    return { reason: error instanceof Error ? error.message : String(error), status: 500 };
  }
  const { statusCode, message, code } = http.body as {
    statusCode: number;
    message: string;
    code?: unknown;
  };
  return typeof code === "string"
    ? { reason: message, status: statusCode, code }
    : { reason: message, status: statusCode };
}
