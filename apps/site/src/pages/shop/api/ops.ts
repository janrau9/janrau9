import { env } from "cloudflare:workers";
import type { APIRoute } from "astro";
import { applyOp, parseOp, readCookie, sessionMember } from "../../../lib/shop";
import { readJson } from "./_shared";

export const prerender = false;

/** One change to one document of the list, from a logged-in phone. */
export const POST: APIRoute = async ({ request }) => {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  if (!env.DB) return Response.json({ error: "unavailable" }, { status: 503 });
  const me = await sessionMember(env.DB, readCookie(request.headers.get("cookie")));
  if (!me) return Response.json({ error: "login" }, { status: 401 });
  const op = parseOp(body.value);
  if (!op) return Response.json({ error: "bad op" }, { status: 400 });
  const result = await applyOp(env.DB, op);
  return result.ok
    ? Response.json({ v: result.version })
    : Response.json({ error: result.error }, { status: result.status });
};
