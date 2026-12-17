import { cleanParts, isUnit, MAX_QTY } from "./shop-parse";
import type { Db } from "./tailored";

/**
 * The family shopping list's server side: 6-digit code login, sessions, and the list's
 * documents (items and checkout trips). The page sends one change at a time as an op
 * on one document, and polls `state` for everyone else's changes.
 */

export const COOKIE = "shop_session";
const SESSION_DAYS = 365;
/** Wrong codes allowed per network, and from everywhere together, per window. */
const LIMIT_PER_NETWORK = 10;
const LIMIT_TOTAL = 200;
const WINDOW_S = 15 * 60;
/** Caps that keep a runaway page from filling the database. */
const MAX_DOCS = { items: 2000, trips: 1000 } as const;

export type Col = keyof typeof MAX_DOCS;
export interface Member {
  id: string;
  name: string;
}
export type Op =
  | { kind: "set"; path: string; data: Record<string, unknown> }
  | { kind: "update"; path: string; data: Record<string, unknown> }
  | { kind: "delete"; path: string };

const now = () => Math.floor(Date.now() / 1000);
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const sha256 = async (s: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const randomId = (bytes: number) => hex(crypto.getRandomValues(new Uint8Array(bytes)).buffer);

/* ———— codes and members (admin) ———— */

/** A uniformly random 6-digit code, leading zeros kept. */
export function newCode(): string {
  const max = 4_294_967_296 - (4_294_967_296 % 1_000_000); // reject the biased tail
  for (;;) {
    const [n = 0] = crypto.getRandomValues(new Uint32Array(1));
    if (n < max) return String(n % 1_000_000).padStart(6, "0");
  }
}

async function freeCode(db: Db): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const code = newCode();
    const taken = await db
      .prepare("SELECT 1 FROM shop_members WHERE code = ? AND revoked_at IS NULL")
      .bind(code)
      .first();
    if (!taken) return code;
  }
  throw new Error("no free code");
}

export const cleanName = (s: unknown) => (typeof s === "string" ? s.trim().replace(/\s+/g, " ").slice(0, 40) : "");

export async function addMember(db: Db, name: string): Promise<{ id: string; code: string }> {
  const id = `m${randomId(6)}`;
  const code = await freeCode(db);
  await db
    .prepare("INSERT INTO shop_members (id, name, code, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, name, code, now())
    .run();
  return { id, code };
}

/** A new code for the same person; phones already logged in stay logged in. */
export async function renewCode(db: Db, id: string): Promise<string> {
  const code = await freeCode(db);
  await db.prepare("UPDATE shop_members SET code = ? WHERE id = ? AND revoked_at IS NULL").bind(code, id).run();
  return code;
}

/** Ends the person's code and every session; their name stays on what they added. */
export async function removeMember(db: Db, id: string): Promise<void> {
  await db.prepare("UPDATE shop_members SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(now(), id).run();
  await db.prepare("DELETE FROM shop_sessions WHERE member_id = ?").bind(id).run();
}

export async function listMembers(db: Db) {
  const { results } = await db
    .prepare(
      `SELECT m.id, m.name, m.code, m.created_at, (SELECT COUNT(*) FROM shop_sessions s WHERE s.member_id = m.id) AS phones
       FROM shop_members m WHERE m.revoked_at IS NULL ORDER BY m.created_at`,
    )
    .bind()
    .all<{ id: string; name: string; code: string; created_at: number; phones: number }>();
  return results;
}

/* ———— login and sessions ———— */

export type Login = { ok: true; token: string; member: Member } | { ok: false; reason: "wrong" | "slow-down" };

export async function login(db: Db, code: unknown, network: string): Promise<Login> {
  const t = now();
  const who = await sha256(`shop:${network}`);
  const since = t - WINDOW_S;
  const mine = await db
    .prepare("SELECT COUNT(*) AS n FROM shop_attempts WHERE who = ? AND ts > ?")
    .bind(who, since)
    .first<{ n: number }>();
  const all = await db
    .prepare("SELECT COUNT(*) AS n FROM shop_attempts WHERE ts > ?")
    .bind(since)
    .first<{ n: number }>();
  if ((mine?.n ?? 0) >= LIMIT_PER_NETWORK || (all?.n ?? 0) >= LIMIT_TOTAL) return { ok: false, reason: "slow-down" };

  const typed = typeof code === "string" ? code.replace(/\D/g, "") : "";
  const member =
    typed.length === 6
      ? await db
          .prepare("SELECT id, name FROM shop_members WHERE code = ? AND revoked_at IS NULL")
          .bind(typed)
          .first<Member>()
      : null;
  if (!member) {
    await db.prepare("INSERT INTO shop_attempts (who, ts) VALUES (?, ?)").bind(who, t).run();
    await db
      .prepare("DELETE FROM shop_attempts WHERE ts < ?")
      .bind(t - 86400)
      .run();
    return { ok: false, reason: "wrong" };
  }
  const token = randomId(32);
  await db
    .prepare("INSERT INTO shop_sessions (token_hash, member_id, created_at) VALUES (?, ?, ?)")
    .bind(await sha256(token), member.id, t)
    .run();
  return { ok: true, token, member };
}

export async function sessionMember(db: Db, token: string | undefined): Promise<Member | null> {
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  return db
    .prepare(
      `SELECT m.id, m.name FROM shop_sessions s JOIN shop_members m ON m.id = s.member_id
       WHERE s.token_hash = ? AND m.revoked_at IS NULL AND s.created_at > ?`,
    )
    .bind(await sha256(token), now() - SESSION_DAYS * 86400)
    .first<Member>();
}

export async function logout(db: Db, token: string | undefined): Promise<void> {
  if (token)
    await db
      .prepare("DELETE FROM shop_sessions WHERE token_hash = ?")
      .bind(await sha256(token))
      .run();
}

export const sessionCookie = (token: string) =>
  `${COOKIE}=${token}; Path=/shop; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
export const clearCookie = () => `${COOKIE}=; Path=/shop; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
export const readCookie = (header: string | null) =>
  header
    ?.split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);

/* ———— the list ———— */

const PATH = /^(items|trips)\/([A-Za-z0-9_-]{1,40})$/;
const isNum = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
const optStr = (v: unknown, max: number) => (typeof v === "string" && v.length <= max ? v : null);
const optNum = (v: unknown, min: number, max: number) => (isNum(v, min, max) ? v : null);
const MAX_TS = 4_102_444_800_000; // year 2100, in milliseconds

/** The fields an item may hold, or null when it cannot be one. */
export function cleanItem(d: Record<string, unknown>) {
  const name = typeof d.name === "string" ? d.name.trim().slice(0, 80) : "";
  if (!name || !isNum(d.qty, 0, MAX_QTY) || d.qty === 0 || !isUnit(d.unit) || typeof d.bought !== "boolean")
    return null;
  const recipes = cleanRecipes(d);
  const parts = cleanParts(d.parts, recipes, d.qty);
  return {
    name,
    qty: d.qty,
    unit: d.unit,
    bought: d.bought,
    createdAt: optNum(d.createdAt, 0, MAX_TS) ?? Date.now(),
    addedBy: optStr(d.addedBy, 40),
    boughtAt: d.bought ? optNum(d.boughtAt, 0, MAX_TS) : null,
    boughtBy: d.bought ? optStr(d.boughtBy, 40) : null,
    ...(recipes.length ? { recipes } : {}),
    ...(parts ? { parts } : {}),
  };
}

/** A recipe is a group label on items: trimmed, spaces collapsed, at most 40 characters. No label is no recipe. */
export const cleanRecipe = (v: unknown) =>
  typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 40) || null : null;

/**
 * The recipes an item belongs to: one means it is listed under that recipe, two or more mean
 * a shared ingredient, listed under Common. At most 10, no repeats in other letters. A list in
 * `recipes` wins; the single `recipe` of the first release is read only when there is none.
 */
export function cleanRecipes(d: Record<string, unknown>): string[] {
  const raw = Array.isArray(d.recipes) ? d.recipes : [d.recipe];
  const out: string[] = [];
  for (const v of raw) {
    const r = cleanRecipe(v);
    if (r && !out.some((o) => o.toLowerCase() === r.toLowerCase())) out.push(r);
  }
  return out.slice(0, 10);
}

/** The fields a checkout trip may hold, or null when it cannot be one. */
export function cleanTrip(d: Record<string, unknown>) {
  if (!isNum(d.at, 0, MAX_TS) || !isNum(d.count, 0, 10_000)) return null;
  const items = Array.isArray(d.items) ? d.items.filter((s) => typeof s === "string").map((s) => s.slice(0, 120)) : [];
  return {
    amount: optNum(d.amount, 0, 100_000_000),
    at: d.at,
    by: optStr(d.by, 40),
    count: Math.floor(d.count),
    items: items.slice(0, 200),
  };
}

const clean = (col: Col, d: Record<string, unknown>) => (col === "items" ? cleanItem(d) : cleanTrip(d));
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseOp(body: unknown): Op | null {
  if (!isObj(body) || typeof body.path !== "string" || !PATH.test(body.path)) return null;
  if (body.kind === "delete") return { kind: "delete", path: body.path };
  if ((body.kind === "set" || body.kind === "update") && isObj(body.data))
    return { kind: body.kind, path: body.path, data: body.data };
  return null;
}

export type Applied = { ok: true; version: number } | { ok: false; status: 400 | 409; error: string };

/**
 * Applies one change. An update to a document that is gone (another phone deleted it)
 * succeeds and changes nothing, so a queued tick never blocks the queue behind it.
 */
export async function applyOp(db: Db, op: Op): Promise<Applied> {
  const [, colRaw, id] = op.path.match(PATH) ?? [];
  const col = colRaw as Col;
  if (!id) return { ok: false, status: 400, error: "bad path" };

  if (op.kind === "delete") {
    await db.prepare("DELETE FROM shop_docs WHERE col = ? AND id = ?").bind(col, id).run();
    return { ok: true, version: await bump(db) };
  }
  const existing = await db
    .prepare("SELECT data FROM shop_docs WHERE col = ? AND id = ?")
    .bind(col, id)
    .first<{ data: string }>();
  let merged: Record<string, unknown>;
  if (op.kind === "update") {
    if (!existing) return { ok: true, version: await version(db) };
    merged = { ...(JSON.parse(existing.data) as Record<string, unknown>), ...op.data };
  } else {
    if (!existing) {
      const count = await db
        .prepare("SELECT COUNT(*) AS n FROM shop_docs WHERE col = ?")
        .bind(col)
        .first<{ n: number }>();
      if ((count?.n ?? 0) >= MAX_DOCS[col]) return { ok: false, status: 409, error: "full" };
    }
    merged = op.data;
  }
  const doc = clean(col, merged);
  if (!doc) return { ok: false, status: 400, error: "bad data" };
  await db
    .prepare(
      `INSERT INTO shop_docs (col, id, data, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (col, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
    )
    .bind(col, id, JSON.stringify(doc), now())
    .run();
  return { ok: true, version: await bump(db) };
}

async function bump(db: Db): Promise<number> {
  await db.prepare("UPDATE shop_meta SET v = v + 1 WHERE k = 'version'").bind().run();
  return version(db);
}

export async function version(db: Db): Promise<number> {
  return (await db.prepare("SELECT v FROM shop_meta WHERE k = 'version'").bind().first<{ v: number }>())?.v ?? 0;
}

/** Everything a phone shows: the list, the trips, and every name that may appear on them. */
export async function state(db: Db) {
  const { results: docs } = await db
    .prepare("SELECT col, id, data FROM shop_docs")
    .bind()
    .all<{ col: Col; id: string; data: string }>();
  const { results: people } = await db.prepare("SELECT id, name FROM shop_members").bind().all<Member>();
  const pick = (c: Col) =>
    docs.filter((d) => d.col === c).map((d) => ({ id: d.id, ...(JSON.parse(d.data) as Record<string, unknown>) }));
  return {
    items: pick("items"),
    trips: pick("trips"),
    names: Object.fromEntries(people.map((p) => [p.id, p.name])),
  };
}
