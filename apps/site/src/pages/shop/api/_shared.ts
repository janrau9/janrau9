/** Largest request body the list accepts: one item or one trip, with room to spare. */
const MAX_BODY = 32 * 1024;

/**
 * Reads a JSON POST body. A request from another site is refused: the session cookie is
 * SameSite=Lax, and the Origin check closes what Lax leaves open.
 */
export async function readJson(
  request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin)
    return { ok: false, response: Response.json({ error: "origin" }, { status: 403 }) };
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    return { ok: false, response: Response.json({ error: "json only" }, { status: 415 }) };
  const text = await request.text();
  if (text.length > MAX_BODY) return { ok: false, response: Response.json({ error: "too large" }, { status: 413 }) };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, response: Response.json({ error: "bad json" }, { status: 400 }) };
  }
}
