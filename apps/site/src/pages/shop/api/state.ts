import { env } from "cloudflare:workers";
import type { APIRoute } from "astro";
import { readCookie, sessionMember, state, version } from "../../../lib/shop";

export const prerender = false;

/**
 * The whole list for a logged-in phone. With ?v= the version it already has, an
 * unchanged list answers { v, same: true } so polling stays cheap.
 */
export const GET: APIRoute = async ({ request, url }) => {
  if (!env.DB) return Response.json({ error: "unavailable" }, { status: 503 });
  const me = await sessionMember(env.DB, readCookie(request.headers.get("cookie")));
  if (!me) return Response.json({ error: "login" }, { status: 401 });
  const v = await version(env.DB);
  if (url.searchParams.get("v") === String(v)) return Response.json({ v, same: true });
  return Response.json({ v, me, ...(await state(env.DB)) });
};
