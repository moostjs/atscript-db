import { HttpError, httpKind, MoostHttp } from "@moostjs/event-http";
import { current } from "@wooksjs/event-core";
import { useBody } from "@wooksjs/http-body";
import { useControllerContext } from "moost";

import { invalidQuery, notFoundError } from "./http-errors";
import { readHttpResponse } from "./http-response";

/** The longest query a POST may bring, in bytes of its body. An app's lower limit counts. */
const MAX_BODY = 1024 * 1024;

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

/**
 * Answers `POST <path>` with the body `{ q }` as `GET <path>?<q>`: the route
 * of the app runs as for a request of its own, inside this one — guards,
 * interceptors, `prepareRequest`, an overridden handler. So there is no second
 * way to the rows that could miss a check.
 */
export async function answerAsGet(): Promise<Response | string> {
  const ctx = current();
  const { req, requestLimits } = httpKind.keys;
  const { url = "", headers } = ctx.get(req);
  if (!/^application\/json\s*(;|$)/i.test(headers["content-type"] ?? "")) {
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
  if (q.includes("#")) {
    throw invalidQuery("q", 'Write "#" as %23 in a query: as it is, it ends the query');
  }
  const own = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || name.startsWith(":") || LEFT_OUT.has(name)) continue;
    own.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const path = url.split("?", 1)[0]!;
  const http = (await useControllerContext().instantiate(MoostHttp)) as MoostHttp;
  const answer = await http.request(`${path}?${q.startsWith("?") ? q.slice(1) : q}`, {
    headers: own,
  });
  if (!answer) throw notFoundError();
  answer.headers.delete("set-cookie"); // on this response already
  if (!/^application\/([\w.-]+\+)?json\b/i.test(answer.headers.get("content-type") ?? "")) {
    return answer;
  }
  // As a text it is compressed like the answer of any route; a `Response` would pass as it is.
  const response = readHttpResponse()!;
  response.status = answer.status;
  answer.headers.forEach((value, name) => {
    if (name !== "content-length") response.setHeader(name, value);
  });
  return answer.text();
}
