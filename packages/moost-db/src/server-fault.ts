import { DbError } from "@atscript/db";
import type { EventContext } from "@wooksjs/event-core";
import { useLogger } from "moost";

/**
 * Whether an error answered with `status` goes to the log: every 5xx, and a
 * `RULE_VIOLATION`, whose text the answer leaves out.
 */
export function isLogged(error: unknown, status: number): boolean {
  return status >= 500 || (error instanceof DbError && error.code === "RULE_VIOLATION");
}

/**
 * Logs an error moost-db answers (or reports) with a 5xx status — a fault of
 * the server's code or of the store behind it — or without its text
 * ({@link isLogged}); any other is not logged. A 503 (contention, a busy
 * store, a closed space) is transient and logged as a warning, as is a
 * refusal (below 500).
 *
 * The default logger prints an `Error` argument by its stack and throws on a
 * `null` / `undefined` one, so: the error goes along only when it has a stack
 * (its message is the line), and the `cause` — passed on its own, since it
 * never reaches the client — as its name and message when it has none (a
 * `DbError`).
 */
export function logServerFault(ctx: EventContext, error: unknown, status: number): void {
  if (!isLogged(error, status)) return;
  let message: string;
  const args: unknown[] = [];
  if (error instanceof Error) {
    message = error.message;
    if (error.stack) args.push(error);
    const { cause } = error;
    if (cause != null) {
      args.push(cause instanceof Error && !cause.stack ? `${cause.name}: ${cause.message}` : cause);
    }
  } else {
    message = String(error);
  }
  const logger = useLogger("moost-db", ctx);
  if (status === 503 || status < 500) logger.warn(message, ...args);
  else logger.error(message, ...args);
}
