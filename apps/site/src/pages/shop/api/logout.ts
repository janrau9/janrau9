import { env } from "cloudflare:workers";
import type { APIRoute } from "astro";
import { clearCookie, logout, readCookie } from "../../../lib/shop";
import { readJson } from "./_shared";

export const prerender = false;

/** Ends this phone's session. */
export const POST: APIRoute = async ({ request }) => {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  if (env.DB) await logout(env.DB, readCookie(request.headers.get("cookie")));
  return new Response(null, { status: 204, headers: { "Set-Cookie": clearCookie() } });
};
