import { HttpError, httpKind, MoostHttp } from "@moostjs/event-http";
import { current } from "@wooksjs/event-core";
import { useBody } from "@wooksjs/http-body";
import { getMoostMate, Inherit, useControllerContext } from "moost";

import { invalidQuery, notFoundError } from "./http-errors";
import { readHttpResponse } from "./http-response";

/** The longest query a POST may bring, in bytes of its body. An app's lower limit counts. */
const MAX_BODY = 1024 * 1024;

/** The controller methods of the POST routes, by path. */
const TWINS: Readonly<Record<string, string>> = {
  query: "queryByPost",
  pages: "pagesByPost",
  geo: "geoByPost",
};

/**
 * Leaves out the POST routes that the controller class `ctor` has a route of
 * its own for. Called before the class is bound: once bound beside another
 * route, ours would answer whenever that one throws (Wooks asks the next
 * handler of a path), so also when it refuses.
 */
export function yieldToOwnPosts(ctor: Function): void {
  for (const path of ownPosts(ctor)) Inherit(false)(ctor.prototype as object, TWINS[path]!);
}

/** Whether every reading route of the class also answers POST. */
export function readsByPost(ctor: Function): boolean {
  return ownPosts(ctor).length === 0;
}

const ownPostsOf = new WeakMap<Function, readonly string[]>();

function ownPosts(ctor: Function): readonly string[] {
  let own = ownPostsOf.get(ctor);
  if (!own) ownPostsOf.set(ctor, (own = findOwnPosts(ctor.prototype as object)));
  return own;
}

function findOwnPosts(proto: object): string[] {
  const names = new Set<string>();
  for (let p: object | null = proto; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const name of Object.getOwnPropertyNames(p)) names.add(name);
  }
  const ours = new Set(Object.values(TWINS));
  const own = new Set<string>();
  for (const name of names) {
    if (name === "constructor" || ours.has(name)) continue;
    const handlers = getMoostMate().read(proto, name)?.handlers as
      | { type: string; method?: string; path?: string }[]
      | undefined;
    for (const { type, method, path = name } of handlers ?? []) {
      const at = path.replace(/^\/+/, "");
      if (type === "HTTP" && (method === "POST" || method === "*") && Object.hasOwn(TWINS, at)) {
        own.add(at);
      }
    }
  }
  return [...own];
}

/**
 * What the request of the GET route does not get: headers about the body, the
 * connection, and conditions — the answer to a POST is never a 304 or a part.
 * The answer is compressed once, by the POST route.
 */
const LEFT_OUT = new Set([
  "accept-encoding",
  "connection",
  "content-encoding",
  "content-length",
  "content-type",
  "expect",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "keep-alive",
  "range",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Paths that an address changes when it is read, so that they would lead to another route. */
const OTHER_ROUTE = /[#\\]|\/(?:\.|%2e){1,2}(?=\/|$)/i;

/**
 * Answers `POST <path>` with the body `{ q }` as `GET <path>?<q>`: the route
 * of the app runs as for a request of its own, inside this one — guards,
 * interceptors, `prepareRequest`, an overridden handler. So there is no second
 * way to the rows that could miss a check.
 */
export async function answerAsGet(): Promise<Response | string> {
  const ctx = current();
  const { req, requestLimits } = httpKind.keys;
  const { url = "", headers, socket } = ctx.get(req);
  // (a client that names the type twice sends "application/json, application/json")
  if (!/^application\/json\s*([;,]|$)/.test(headers["content-type"] ?? "")) {
    throw new HttpError(415, 'Send the query as JSON: { "q": "…" }');
  }
  const limits = ctx.get(requestLimits);
  const maxInflated = Math.min(limits?.maxInflated ?? MAX_BODY, MAX_BODY);
  ctx.set(requestLimits, { ...limits, maxInflated });
  const body = (await useBody(ctx).parseBody<unknown>()) as { q?: unknown } | null | undefined;
  const q = body?.q;
  if (typeof q !== "string") {
    throw invalidQuery("q", 'The body must be { "q": "…" }, with the query of the address as text');
  }
  if (q.length > MAX_BODY) throw new HttpError(413); // (an interceptor read the body before)
  if (/[#\r\n\t]/.test(q)) {
    throw invalidQuery("q", 'Write "#" as %23 in a query, a line break as %0A and a tab as %09');
  }
  if (url.includes("?")) {
    throw invalidQuery("", "The query stands in the body: the address of a POST has none");
  }
  if (OTHER_ROUTE.test(url)) {
    throw invalidQuery("", "This path cannot be read by POST");
  }
  const own = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || name.startsWith(":") || LEFT_OUT.has(name)) continue;
    own.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  // HTTP/2 names the host apart
  const authority = headers[":authority"];
  if (typeof authority === "string" && !own.has("host")) own.set("host", authority);
  const http = (await useControllerContext().instantiate(MoostHttp)) as MoostHttp;
  const address = `http://localhost${url}?${q.startsWith("?") ? q.slice(1) : q}`;
  const { remoteAddress, encrypted } = socket as typeof socket & { encrypted?: boolean };
  const answer = await http.fetch(new Request(address, { headers: own }), {
    remoteAddress,
    encrypted,
  });
  if (!answer) throw notFoundError();
  answer.headers.delete("set-cookie"); // on this response already
  const json = /^application\/([\w.-]+\+)?json\b/i.test(answer.headers.get("content-type") ?? "");
  if (!json || answer.headers.has("content-encoding")) return answer;
  // As a text it is compressed like the answer of any route; a `Response` would pass as it is.
  const response = readHttpResponse()!;
  response.status = answer.status;
  answer.headers.forEach((value, name) => {
    if (name !== "content-length") response.setHeader(name, value);
  });
  return answer.text();
}
