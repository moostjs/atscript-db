import { createHash } from "node:crypto";

import type { AtscriptDbReadable, TDbOffline } from "@atscript/db";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import { readHttpResponse, type THttpResponse } from "./http-response";
import { childrenOf, relTarget, type TWithEntry } from "./relation-predicates";

/** On an answer with rows that the client may keep: what it may keep ({@link TDbOffline}). */
export const OFFLINE_HEADER = "atscript-offline";
/** Whom the answer is for, as a hash. */
export const OFFLINE_OWNER_HEADER = "atscript-offline-owner";

/** `@db.http.offline` of an interface; the whole table needs a primary key (`hasKey`). */
export function declaredOffline(
  type: TAtscriptAnnotatedType,
  hasKey = true,
): TDbOffline | undefined {
  const value = (type.metadata as ReadonlyMap<string, unknown>).get("db.http.offline");
  if (!value) return undefined;
  return value === "all" && hasKey ? "all" : "seen";
}

/**
 * What a client may keep of the rows of `readable`. Nothing when a field is
 * encrypted, whatever the model says: it leaves the server in plain text. The
 * compiler refuses such a model; a type put together at run time comes here.
 */
export function offlineOf(readable: AtscriptDbReadable<any>): TDbOffline | undefined {
  const declared = declaredOffline(readable.type, readable.primaryKeys?.length > 0);
  return declared && !readable.fieldDescriptors.some((fd) => fd.encrypted) ? declared : undefined;
}

/** Whether every table that `$with` reads from lets its rows be kept, the one between two tables included. */
export function withOffline(withRels: unknown, readable: AtscriptDbReadable<any>): boolean {
  if (!Array.isArray(withRels)) return withRels === undefined;
  return (withRels as TWithEntry[]).every((rel) => {
    const target = relTarget(readable, rel.name);
    const via = readable.relations.get(rel.name)?.viaType?.();
    return (
      target !== undefined &&
      offlineOf(target) !== undefined &&
      (!via || declaredOffline(via) !== undefined) &&
      withOffline(childrenOf(rel), target)
    );
  });
}

/** Marks the current answer: its rows may be kept (`rows`), and whom it is for. */
export function markOffline(rows: TDbOffline | undefined, owner: string | undefined): void {
  let response: THttpResponse;
  try {
    response = readHttpResponse()!;
  } catch {
    return; // no HTTP request (a direct call)
  }
  if (rows) response.setHeader(OFFLINE_HEADER, rows);
  if (owner) response.setHeader(OFFLINE_OWNER_HEADER, hashOf(owner));
}

/** The same for the same owner on every server, and no id that somebody can read. */
function hashOf(owner: string): string {
  return createHash("sha256").update(`atscript-offline:${owner}`).digest("base64url").slice(0, 22);
}
