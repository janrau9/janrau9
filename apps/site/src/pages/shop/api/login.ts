import { env } from "cloudflare:workers";
import type { APIRoute } from "astro";
import { login, sessionCookie } from "../../../lib/shop";
import { readJson } from "./_shared";

export const prerender = false;

/** Trades a 6-digit code for a session cookie on this phone. */
export const POST: APIRoute = async ({ request }) => {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  if (!env.DB) return Response.json({ error: "unavailable" }, { status: 503 });
  const network = request.headers.get("cf-connecting-ip") ?? "local";
  const code = typeof body.value === "object" && body.value ? (body.value as { code?: unknown }).code : undefined;
  const result = await login(env.DB, code, network);
  if (!result.ok) return Response.json({ error: result.reason }, { status: result.reason === "slow-down" ? 429 : 401 });
  return Response.json({ me: result.member }, { headers: { "Set-Cookie": sessionCookie(result.token) } });
};
