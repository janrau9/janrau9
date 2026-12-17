/**
 * Reads what someone types into the shopping list's add box: "2 kg rice", "rice 2kg",
 * "6 eggs", "eggs x6". Shared by the page (to add and preview) and the server (to know
 * the units). Anything it does not recognise stays part of the name, so "7up" or
 * "vitamin b12" are never split.
 */

export const UNIT_ALIASES = {
  pcs: ["pc", "pcs", "piece", "pieces"],
  kg: ["kg", "kgs", "kilo", "kilos"],
  g: ["g", "gr", "gram", "grams"],
  L: ["l", "liter", "liters", "litre", "litres", "ltr"],
  mL: ["ml"],
  pack: ["pack", "packs", "pk"],
  dozen: ["dozen", "doz", "dz"],
  box: ["box", "boxes"],
  bottle: ["bottle", "bottles", "btl"],
  can: ["can", "cans"],
  bag: ["bag", "bags"],
} as const;

export type Unit = keyof typeof UNIT_ALIASES;
export const UNITS = Object.keys(UNIT_ALIASES) as Unit[];
export const isUnit = (u: unknown): u is Unit => typeof u === "string" && u in UNIT_ALIASES;
/** The most a quantity may be; anything larger is a typo. */
export const MAX_QTY = 9999;

/** How much of a shared item each recipe needs, keyed by the recipe's name. */
export type Parts = Record<string, number>;
/**
 * The split of a shared item between its recipes, or null when there is none to trust: it
 * needs two recipes or more, one positive amount for each and no other, adding up to qty.
 * Anything else (a recipe added or removed, the total edited) drops the split, and every
 * recipe then shows the total.
 */
export function cleanParts(parts: unknown, recipes: string[], qty: number): Parts | null {
  if (recipes.length < 2 || typeof parts !== "object" || parts === null || Array.isArray(parts)) return null;
  const given = Object.entries(parts as Record<string, unknown>);
  if (given.length !== recipes.length) return null;
  const out: Parts = {};
  let sum = 0;
  for (const r of recipes) {
    const v = given.find(([k]) => k.trim().toLowerCase() === r.toLowerCase())?.[1];
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
    out[r] = v;
    sum += v;
  }
  return Math.abs(sum - qty) < 1e-6 ? out : null;
}

export interface Parsed {
  name: string;
  qty: number;
  unit: Unit;
  /** False when no amount was typed: the page then asks for one. */
  found: boolean;
}

const UNIT_OF = new Map<string, Unit>();
for (const u of UNITS) for (const alias of UNIT_ALIASES[u]) UNIT_OF.set(alias, u);
const unitOf = (word: string | undefined) => (word ? UNIT_OF.get(word.toLowerCase()) : undefined);

const NUM = "(\\d+(?:[.,]\\d+)?|\\d+/\\d+|½|¼|¾)";
const UNIT_RE = [...UNIT_OF.keys()].sort((a, b) => b.length - a.length).join("|");
const GLUED = new RegExp(`^${NUM}(${UNIT_RE})\\.?$`, "i"); // 2kg, 1.5L
const TIMES = new RegExp(`^(?:[x×]${NUM}|${NUM}[x×])$`, "i"); // x6, 6x
const PLAIN = new RegExp(`^${NUM}$`);

function toNum(s: string): number {
  if (s === "½") return 0.5;
  if (s === "¼") return 0.25;
  if (s === "¾") return 0.75;
  if (s.includes("/")) {
    const [a, b] = s.split("/").map(Number);
    return a !== undefined && b ? a / b : Number.NaN;
  }
  return Number(s.replace(",", "."));
}

export function parseItem(raw: string): Parsed {
  const words = raw.trim().split(/\s+/).filter(Boolean);
  const none: Parsed = { name: words.join(" "), qty: 1, unit: "pcs", found: false };
  if (words.length < 2) return none;

  const take = (n: string | undefined, unit: Unit | undefined, rest: string[]): Parsed | null => {
    if (!n || !unit) return null;
    const qty = toNum(n);
    const words = rest[0]?.toLowerCase() === "of" ? rest.slice(1) : rest;
    const name = words.join(" ");
    if (!Number.isFinite(qty) || qty <= 0 || qty > MAX_QTY || !name || unitOf(name)) return null;
    return { name, qty, unit, found: true };
  };
  const first = words[0] ?? "";
  const second = words[1];
  const last = words.at(-1) ?? "";
  const beforeLast = words.at(-2);
  let m: RegExpMatchArray | null;

  // The amount at the start: "2kg rice", "x6 eggs", "2 kg rice", "6 eggs".
  m = first.match(GLUED);
  const a = m && take(m[1], unitOf(m[2]), words.slice(1));
  if (a) return a;
  m = first.match(TIMES);
  const b = m && take(m[1] ?? m[2], "pcs", words.slice(1));
  if (b) return b;
  if (PLAIN.test(first)) {
    const c = take(first, unitOf(second), words.slice(2)) ?? take(first, "pcs", words.slice(1));
    if (c) return c;
  }
  // The amount at the end, which needs a unit or an x: "rice 2kg", "eggs x6", "tuna 2 cans".
  m = last.match(GLUED);
  const d = m && take(m[1], unitOf(m[2]), words.slice(0, -1));
  if (d) return d;
  m = last.match(TIMES);
  const e = m && take(m[1] ?? m[2], "pcs", words.slice(0, -1));
  if (e) return e;
  if (words.length > 2 && beforeLast && PLAIN.test(beforeLast)) {
    const f = take(beforeLast, unitOf(last), words.slice(0, -2));
    if (f) return f;
  }
  return none;
}
