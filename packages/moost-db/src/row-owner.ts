import type { AtscriptDbReadable, TDbOwner } from "@atscript/db";
import { current, key, tryGetCurrent } from "@wooksjs/event-core";
import {
  defineBeforeInterceptor,
  getControllerContext,
  Intercept,
  TInterceptorPriority,
} from "moost";

/**
 * What {@link AsDbReadableController.rowOwner} returns to serve the rows of
 * every owner, on purpose — an endpoint of the operator of the app.
 */
export const ALL_OWNERS = Symbol.for("atscript-db.allOwners") as TAllOwners;

/** The type of {@link ALL_OWNERS} — one that a method returning it infers as it is. */
export type TAllOwners = symbol & { readonly __allOwners: true };

/** Whose rows a request works on — see `AsDbReadableController.rowOwner`. */
export type TRequestOwner = TDbOwner | TAllOwners;

/** @internal Chooses the rows of the current request (`AsDbReadableController`). */
export const BIND_ROWS = Symbol.for("atscript-db.bindRows");

/** What the interceptor and a delegating controller call. */
export interface TRowBinder {
  /** `undefined`: the controller has no `rowOwner()`, or its rows are chosen already. */
  [BIND_ROWS]?(again?: boolean): Promise<void> | undefined;
}

/**
 * The tables bound for this request, per controller. A child event (a source
 * controller evaluated in the same request, an action route run from another
 * one) sets a map of its own, so what it binds never reaches its parent.
 */
const requestRows = key<ReadonlyMap<object, AtscriptDbReadable<any>>>("atscript_db_request_rows");

/** The rows bound for `controller` in this request, if any. */
export function rowsOfRequest<R extends AtscriptDbReadable<any>>(
  controller: object,
): R | undefined {
  const ctx = tryGetCurrent();
  return ctx?.has(requestRows)
    ? (ctx.get(requestRows).get(controller) as R | undefined)
    : undefined;
}

export function setRowsOfRequest(controller: object, rows: AtscriptDbReadable<any>): void {
  const ctx = current();
  const known = ctx.has(requestRows) ? ctx.get(requestRows) : [];
  ctx.set(requestRows, new Map([...known, [controller, rows]]));
}

/**
 * Asks the controller for the owner of the request's rows, once per request:
 * after every guard (the caller is known) and before the action gate, the
 * arguments and the handler.
 */
export const UseRowOwner = () =>
  Intercept(
    defineBeforeInterceptor(
      () => getControllerContext<TRowBinder>()?.instance?.[BIND_ROWS]?.(true),
      TInterceptorPriority.GUARD + 0.5,
    ),
  );

/** Why the app does not start with a controller of `readable` that has no `rowOwner()`. */
export function noRowOwner({ tableName, ownership }: AtscriptDbReadable<any>): string {
  if (ownership?.fields) {
    const names = ownership.fields.map(({ name }) => `'${name}'`).join(", ");
    return (
      `the rows of "${tableName}" belong to owners (@db.table.ownedBy ${names}) — implement rowOwner() ` +
      `to say whose rows a request works on, or return ALL_OWNERS from it to serve all of them`
    );
  }
  return (
    `"${tableName}" holds the rows of several owners and cannot tell them apart: ${ownership?.problem} — ` +
    `return ALL_OWNERS from rowOwner() to serve all of them`
  );
}
