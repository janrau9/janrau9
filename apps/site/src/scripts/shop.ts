/**
 * The shopping list page. One change is one op on one document (an item or a trip). Changes
 * go to /shop/api/ops; a change that cannot get through waits in a queue kept on this phone
 * and is sent, in order, when the signal returns. Everyone else's changes arrive by polling
 * /shop/api/state every few seconds while the page is open.
 */
import { cleanParts, MAX_QTY, type Parts, parseItem, UNITS, type Unit } from "../lib/shop-parse";

type Item = {
  name: string;
  qty: number;
  unit: Unit;
  bought: boolean;
  createdAt: number;
  addedBy: string | null;
  boughtAt: number | null;
  boughtBy: string | null;
  /**
   * The recipes that use this item. One: listed under that recipe. None, or two and more (a
   * shared ingredient): listed under Common.
   */
  recipes?: string[];
  /** For a shared item: how much each recipe needs. The total is qty. */
  parts?: Parts | null;
};
type Trip = { amount: number | null; at: number; by: string | null; count: number; items: string[] };
type Data = Record<string, unknown>;
type Op = { kind: "set" | "update"; path: string; data: Data } | { kind: "delete"; path: string };
type State = {
  v: number;
  same?: true;
  me?: { id: string; name: string };
  items?: (Item & { id: string })[];
  trips?: (Trip & { id: string })[];
  names?: Record<string, string>;
};

const POLL_MS = 4000;
const TIMEOUT_MS = 8000;
const Q_KEY = "shop-queue-v1";
/** The last list this phone saw, so the page opens with no signal. */
const S_KEY = "shop-state-v1";
/** The recipe this phone is adding to. Each phone picks its own. */
const R_KEY = "shop-recipe-v1";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const dialog = (id: string) => $<HTMLDialogElement>(id);

const peso = new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" });
const qtyF = new Intl.NumberFormat("en-PH", { maximumFractionDigits: 3 });
const dayF = new Intl.DateTimeFormat("en-PH", { day: "numeric", month: "short" });
const esc = (s: unknown) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );
const num = (v: string) => {
  const n = Number.parseFloat(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const COUNT: Partial<Record<Unit, string>> = {
  pack: "packs",
  box: "boxes",
  bottle: "bottles",
  can: "cans",
  bag: "bags",
};
const amount = (it: { qty: number; unit: Unit }) =>
  `${qtyF.format(it.qty)} ${(it.qty !== 1 && COUNT[it.unit]) || it.unit}`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const newId = (p: string) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const CHECK =
  '<svg viewBox="0 0 24 24" fill="none" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const GRIP =
  '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>';
const PEN =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg>';

for (const id of ["qUnit", "eUnit"]) $(id).innerHTML = UNITS.map((u) => `<option>${u}</option>`).join("");
for (const b of document.querySelectorAll<HTMLButtonElement>("[data-close]"))
  b.onclick = () => b.closest("dialog")?.close();
for (const d of document.querySelectorAll("dialog"))
  d.onclick = (e) => {
    if (e.target === d) d.close();
  };

let me: { id: string; name: string } | null = null;
let version = -1;
let baseItems = new Map<string, Item>();
let baseTrips = new Map<string, Trip>();
let items = new Map<string, Item>();
let trips = new Map<string, Trip>();
let names: Record<string, string> = {};
let ready = false;
const status = (t: string) => {
  $("status").textContent = t;
};
const who = (id: string | null) => (id && names[id]) || "Someone";

/** Items saved by the first recipe release carry one `recipe`; read it as `recipes`. */
function fromV1(d: Item & { recipe?: unknown }): Item {
  const { recipe, ...rest } = d;
  if (rest.recipes || typeof recipe !== "string") return rest;
  return { ...rest, recipes: [recipe] };
}
const recs = (it: Item) => it.recipes ?? [];
/** The group an item is listed under: its one recipe, or null for Common. */
const home = (it: Item) => (recs(it).length === 1 ? (recs(it)[0] ?? null) : null);
const key = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const withRecipe = (list: string[], r: string) => (list.some((x) => key(x) === key(r)) ? list : [...list, r]);
/** Each recipe's share of an item, when it is known: one recipe has it all. */
function shares(it: Item): Parts | null {
  const r = recs(it);
  if (r.length === 1 && r[0]) return { [r[0]]: it.qty };
  return cleanParts(it.parts, r, it.qty);
}
/** What one recipe needs of an item: its share, or the whole amount when the split is unknown. */
const need = (it: Item, r: string) => Object.entries(shares(it) ?? {}).find(([k]) => key(k) === key(r))?.[1] ?? it.qty;
/** Adds q of an item to recipe r's share. */
function addShare(p: Parts, r: string, q: number): Parts {
  const k = Object.keys(p).find((x) => key(x) === key(r)) ?? r;
  return { ...p, [k]: (p[k] ?? 0) + q };
}
/** Shows a change at once; the next poll confirms it. */
function patchLocal(id: string, patch: Partial<Item>) {
  const it = baseItems.get(id);
  if (it) baseItems.set(id, { ...it, ...patch });
  refresh();
}

/* ———— talking to the server ———— */

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}
async function api<T>(path: string, body?: unknown): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(
      path,
      body === undefined
        ? { signal: ctrl.signal, credentials: "same-origin" }
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
            signal: ctrl.signal,
            credentials: "same-origin",
          },
    );
    if (!res.ok) throw new HttpError(res.status);
    return (res.status === 204 ? undefined : await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

/* ———— the queue of changes not yet saved ———— */

let queue: Op[] = [];
try {
  const saved: unknown = JSON.parse(localStorage.getItem(Q_KEY) ?? "[]");
  if (Array.isArray(saved)) queue = saved as Op[];
} catch {}
const saveQ = () => {
  try {
    localStorage.setItem(Q_KEY, JSON.stringify(queue));
  } catch {}
};

/** Applies one change to a copy of the list it belongs to (col: "items" or "trips"). */
function applyOp<T>(m: Map<string, T>, o: Op, col: string) {
  const [c, id = ""] = o.path.split("/");
  if (c !== col) return;
  if (o.kind === "delete") m.delete(id);
  else if (o.kind === "set") m.set(id, o.data as T);
  else if (m.has(id)) m.set(id, { ...m.get(id), ...o.data } as T);
}
function overlay<T>(base: Map<string, T>, col: string): Map<string, T> {
  const m = new Map(base);
  for (const o of queue) applyOp(m, o, col);
  return m;
}

function refresh() {
  items = overlay(baseItems, "items");
  trips = overlay(baseTrips, "trips");
  if (queue.length && stuck)
    status(`No signal. ${plural(queue.length, "change")} waiting, saved when you're back online.`);
  else if ($("status").textContent?.startsWith("No signal")) status("");
  render();
}

/** What retrying cannot fix: the change is dropped (400, 409) or waits for a login (401). */
function fatal(e: unknown): boolean {
  if (!(e instanceof HttpError)) return false;
  if (e.status === 401) {
    showGate();
    return false;
  }
  if (e.status === 409) status("The list is full. Check out bought items to make room.");
  return e.status === 400 || e.status === 409;
}

/**
 * Every change goes through the queue: the queue is drawn over the list, so a tap shows at
 * once, and flush() sends the changes in order behind it. With no signal they wait there.
 */
async function send(op: Op): Promise<boolean> {
  queue.push(op);
  saveQ();
  refresh();
  void flush();
  return true;
}

let flushing = false;
/** A send has failed for want of signal, so the page says changes are waiting. */
let stuck = false;
/** Changes the server has taken; a poll that overlaps one may predate it, and is not used. */
let acked = 0;
/** The change at the head of the queue was refused, so it is not kept. */
let fatalSeen = false;
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let backoff = 2000;
const flushSoon = (ms = backoff) => {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, ms);
};
async function flush() {
  if (flushing || !queue.length || !me) return;
  flushing = true;
  while (queue[0]) {
    try {
      await api("/shop/api/ops", queue[0]);
    } catch (e) {
      if (!fatal(e)) {
        flushing = false;
        stuck = true;
        backoff = Math.min(backoff * 2, 30000);
        refresh();
        flushSoon();
        return;
      }
      fatalSeen = true;
      version = -1; // the change was refused: the next poll fetches the whole list to undo it here
    }
    const done = queue.shift();
    // Taken: keep it in the list now, or the screen would flip back until the next poll lands.
    if (done && !fatalSeen) {
      applyOp(baseItems, done, "items");
      applyOp(baseTrips, done, "trips");
    }
    fatalSeen = false;
    acked++;
    saveQ();
  }
  flushing = false;
  stuck = false;
  backoff = 2000;
  refresh();
  pollSoon(0);
}

/* ———— polling ———— */

let pollTimer: ReturnType<typeof setTimeout> | undefined;
let polling = false;
const pollSoon = (ms = POLL_MS) => {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, ms);
};
function applyState(s: State) {
  if (!s.me) return;
  me = s.me;
  names = s.names ?? {};
  baseItems = new Map((s.items ?? []).map(({ id, ...d }) => [id, fromV1(d)]));
  baseTrips = new Map((s.trips ?? []).map(({ id, ...d }) => [id, d]));
  version = s.v;
  $("meName").textContent = `Logged in as ${me.name}`;
}
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const before = acked;
    const s = await api<State>(`/shop/api/state${version >= 0 ? `?v=${version}` : ""}`);
    if (acked !== before) {
      // A change was saved while this answer was on its way, so it may not hold it yet.
      polling = false;
      pollSoon(0);
      return;
    }
    if (!s.same && s.me) {
      applyState(s);
      try {
        localStorage.setItem(S_KEY, JSON.stringify(s));
      } catch {}
    }
    showApp();
    ready = true;
    refresh();
    if (queue.length) flushSoon(0);
  } catch (e) {
    if (e instanceof HttpError && e.status === 401) {
      polling = false;
      showGate();
      return;
    }
    if (ready && !queue.length) status("No connection. The list may be out of date.");
    if (!ready) {
      polling = false;
      showGate();
      $("codeMsg").textContent = "Could not reach the list. Check your connection.";
      return;
    }
  }
  polling = false;
  if (!document.hidden) pollSoon();
}
addEventListener("online", () => {
  pollSoon(0);
  flushSoon(0);
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    pollSoon(0);
    flushSoon(0);
  }
});

/* ———— screens ———— */

function showGate() {
  me = null;
  ready = false;
  try {
    localStorage.removeItem(S_KEY);
  } catch {}
  version = -1;
  clearTimeout(pollTimer);
  $("app").hidden = true;
  $("bar").hidden = true;
  $("gate").hidden = false;
  input("code").focus();
}
function showApp() {
  if (!$("app").hidden) return;
  $("gate").hidden = true;
  $("app").hidden = false;
  $("bar").hidden = false;
}

$("codeForm").onsubmit = async (e) => {
  e.preventDefault();
  const code = input("code").value.replace(/\D/g, "");
  if (code.length !== 6) {
    $("codeMsg").textContent = "The code has 6 digits.";
    return;
  }
  $<HTMLButtonElement>("codeBtn").disabled = true;
  try {
    await api("/shop/api/login", { code });
    $("codeMsg").textContent = "";
    input("code").value = "";
    await poll();
  } catch (err) {
    $("codeMsg").textContent =
      err instanceof HttpError && err.status === 401
        ? "That code doesn't work. Check it and try again."
        : err instanceof HttpError && err.status === 429
          ? "Too many tries. Wait 15 minutes, then try again."
          : "Could not reach the list. Check your connection.";
  }
  $<HTMLButtonElement>("codeBtn").disabled = false;
};

$("logout").onclick = async () => {
  if (queue.length) {
    status(`Wait: ${plural(queue.length, "change")} not saved yet.`);
    return;
  }
  try {
    await api("/shop/api/logout", {});
  } catch {}
  showGate();
};

/* ———— rendering ———— */

function row(id: string, it: Item, grip = false, note = "", qty = it.qty) {
  // Common shows the total and each recipe's share; a recipe shows its share, then the total.
  const whole = qty === it.qty;
  const split = recs(it).length > 1 && whole ? shares(it) : null;
  const bits = whole ? [amount(it)] : [amount({ qty, unit: it.unit }), `${amount(it)} in all`];
  if (split)
    bits.push(
      Object.entries(split)
        .map(([r, q]) => `${r} ${qtyF.format(q)}`)
        .join(", "),
    );
  else if (recs(it).length > 1 && whole) bits.push(recs(it).join(", "));
  if (note) bits.push(note);
  if (it.bought && it.boughtBy) bits.push(`by ${who(it.boughtBy)}`);
  else if (!it.bought && it.addedBy && it.addedBy !== me?.id) bits.push(`from ${who(it.addedBy)}`);
  const on = sorting && !it.bought ? picked.has(id) : it.bought;
  return `<li class="${it.bought ? "done" : ""}${sorting && picked.has(id) ? " picked" : ""}" data-id="${esc(id)}">
    <button class="row" data-act="tick" aria-pressed="${on}">
      <span class="dot">${CHECK}</span>
      <span class="txt"><span class="n">${esc(it.name)}</span><span class="m">${esc(bits.join(" · "))}</span></span>
    </button>
    ${grip ? `<span class="grip" aria-hidden="true" title="Drag to another recipe">${GRIP}</span>` : ""}
    <button class="pen" data-act="edit" aria-label="Edit ${esc(it.name)}">${PEN}</button>
  </li>`;
}
function tripRow(id: string, t: Trip) {
  const bits = [dayF.format(t.at), plural(t.count, "item")];
  if (t.by) bits.push(`by ${who(t.by)}`);
  return `<li class="trip" data-trip="${esc(id)}"><div class="row"><span class="txt"><span class="cost">${
    t.amount == null ? "No total" : esc(peso.format(t.amount))
  }</span><span class="m">${esc(bits.join(" · "))}</span></span></div>
    <button class="pen" data-act="trip" aria-label="Edit trip">${PEN}</button></li>`;
}

/** Every recipe on the list, oldest first, spelled as first written. */
function recipeNames(): string[] {
  const first = new Map<string, [string, number]>();
  for (const it of items.values())
    for (const r of recs(it)) {
      const k = key(r);
      const seen = first.get(k);
      if (!seen || it.createdAt < seen[1]) first.set(k, [r, it.createdAt]);
    }
  return [...first.values()].sort((a, b) => a[1] - b[1]).map(([n]) => n);
}
/** A typed recipe name, cleaned, and matched to one already on the list so "adobo" joins "Adobo". */
function pickRecipe(raw: string): string | null {
  const n = raw.replace(/\s+/g, " ").trim().slice(0, 40);
  if (!n) return null;
  return recipeNames().find((r) => key(r) === key(n)) ?? cap(n);
}
/** "adobo, Sinigang" typed in the edit sheet, as a list of recipes. */
const pickRecipes = (raw: string) =>
  raw.split(",").reduce<string[]>((l, part) => {
    const r = pickRecipe(part);
    return r ? withRecipe(l, r) : l;
  }, []);

let current: string | null = null;
try {
  current = localStorage.getItem(R_KEY) || null;
} catch {}
function setRecipe(r: string | null) {
  current = r;
  try {
    if (r) localStorage.setItem(R_KEY, r);
    else localStorage.removeItem(R_KEY);
  } catch {}
  input("aName").placeholder = `Add to ${r ?? "Common"}`;
  $("rBtn").setAttribute("aria-label", `Choose recipe (now ${r ?? "Common"})`);
  $("rBtn").classList.toggle("on", !!r);
  preview();
  if (ready) render(); // moves "Adding here" to the chosen group
}

/**
 * The list, ticked items crossed out in place. With recipes: Common first, holding shared
 * ingredients and items of no recipe; then each recipe with its own items and, again, the
 * shared ones it uses. A shared item is one item shown in several places, so one tick crosses
 * it out everywhere.
 */
function group(all: [string, Item][]) {
  if (!all.some(([, i]) => recs(i).length)) return `<ul>${all.map(([id, i]) => row(id, i)).join("")}</ul>`;
  const uses = (i: Item, r: string) => recs(i).some((x) => key(x) === key(r));
  // The same name in two groups (units that cannot be added up): each row says where the other is.
  const where = new Map<string, Set<string>>();
  for (const [, i] of all)
    if (!i.bought) where.set(key(i.name), (where.get(key(i.name)) ?? new Set()).add(home(i) ?? "Common"));
  const also = (i: Item, g: string) => {
    const other = i.bought ? [] : [...(where.get(key(i.name)) ?? [])].filter((x) => x !== g);
    return other.length ? `also in ${other.join(", ")}` : "";
  };
  const part = (name: string | null, list: [string, Item][]) => {
    const label = name ?? "Common";
    const left = list.filter(([, i]) => !i.bought).length;
    const count = !list.length ? "" : left ? `${left} left` : "all ticked";
    // Only an item's own place has the drag handle; a shared item is dragged from Common.
    const rows = list
      .map(([id, i]) => row(id, i, !name || home(i) !== null, also(i, label), name ? need(i, name) : i.qty))
      .join("");
    return `<section class="grp" data-recipe="${esc(name ?? "")}"><h3><span>${esc(label)} <i>${count}</i></span>${
      (name ? key(name) : null) === (current ? key(current) : null)
        ? `<span class="here">Adding here</span>`
        : `<button class="link" type="button" data-act="rcp" data-recipe="${esc(name ?? "")}" aria-label="Add items to ${esc(label)}">Add here</button>`
    }</h3><ul>${rows || `<li class="empty">Drag items here</li>`}</ul></section>`;
  };
  return [
    part(
      null,
      all.filter(([, i]) => home(i) === null),
    ),
    ...recipeNames().flatMap((r) => {
      const list = all.filter(([, i]) => uses(i, r));
      return list.length ? [part(r, list)] : [];
    }),
  ].join("");
}

/**
 * Items on the list more than once: same name and unit, not yet bought. Adding merges them,
 * but rows logged before that, or sorted apart later, wait for a one-tap merge.
 */
function dupes(all: [string, Item][]) {
  const sets = new Map<string, [string, Item][]>();
  for (const e of all)
    if (!e[1].bought) {
      const k = `${key(e[1].name)}|${e[1].unit}`;
      sets.set(k, [...(sets.get(k) ?? []), e]);
    }
  return [...sets.values()].filter((l) => l.length > 1);
}
const mergedQty = (list: [string, Item][]) =>
  Math.min(
    MAX_QTY,
    list.reduce((n, [, i]) => n + i.qty, 0),
  );
function dupeLine(list: [string, Item][], n: number) {
  const [, first] = list[0] ?? [];
  if (!first) return "";
  const parts = list.map(([, i]) => `${recs(i).join(", ") || "Common"} ${amount(i)}`).join(", ");
  const total = amount({ qty: mergedQty(list), unit: first.unit });
  return `<p class="dupe">${esc(first.name)} is listed ${list.length === 2 ? "twice" : `${list.length} times`}: ${esc(parts)}. <button class="link" type="button" data-merge="${n}">Merge into ${esc(total)}</button></p>`;
}
let shownDupes: [string, Item][][] = [];

/**
 * Rewrites a part of the page only when its HTML changed. A poll lands every few seconds;
 * rebuilding the list each time cut a scroll short on phones and made the page jump.
 */
const shownHtml = new Map<string, string>();
function setHtml(id: string, html: string) {
  if (shownHtml.get(id) === html) return;
  shownHtml.set(id, html);
  $(id).innerHTML = html;
}

function render() {
  if (drag) {
    stale = true;
    return;
  }
  const all = [...items.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt);
  const left = all.filter(([, i]) => !i.bought).length;
  const ticked = all.length - left;
  const tl = [...trips.entries()].sort((a, b) => b[1].at - a[1].at);
  const spent = tl.reduce((s, [, t]) => s + (t.amount ?? 0), 0);
  const active = document.activeElement as HTMLElement | null;
  const focusId = active?.closest<HTMLElement>("li[data-id]")?.dataset.id;
  const focusAct = active?.dataset.act;
  shownDupes = sorting ? [] : dupes(all);
  setHtml("dupes", shownDupes.map(dupeLine).join(""));
  setHtml(
    "todo",
    all.length ? group(all) : `<p class="empty">${ready ? "All done. Add something below." : "Loading…"}</p>`,
  );
  setHtml("trips", tl.map(([id, t]) => tripRow(id, t)).join(""));
  $("left").textContent = plural(left, "item");
  $("sortBtn").hidden = !left && !sorting;
  $("checkout").hidden = !ticked || sorting;
  $("checkout").textContent = `Checkout (${ticked} ticked)`;
  $("sub").textContent = !ready
    ? "Loading…"
    : tl.length
      ? `Spent ${peso.format(spent)} over ${plural(tl.length, "trip")}`
      : "Nothing spent yet";
  $("tripH").hidden = !tl.length;
  if (focusId && focusAct)
    document
      .querySelector<HTMLElement>(`li[data-id="${CSS.escape(focusId)}"] [data-act="${focusAct}"]`)
      ?.focus({ preventScroll: true });
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
let undoFn: (() => Promise<unknown>) | null = null;
function toast(text: string, undo: () => Promise<unknown>) {
  $("toastT").textContent = text;
  undoFn = undo;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    $("toast").hidden = true;
    undoFn = null;
  }, 6000);
}
$("toastB").onclick = async () => {
  const f = undoFn;
  undoFn = null;
  $("toast").hidden = true;
  if (f) await f();
};

/* ———— adding: "2 kg rice" goes straight in; "rice" asks how much ———— */

/** Says what the typed text will add; empty while nothing is typed. */
function preview() {
  const v = input("aName").value;
  if (!v.trim()) {
    $("preview").textContent = "";
    return;
  }
  const p = parseItem(v);
  const to = current ? ` to <b>${esc(current)}</b>` : "";
  const hit = p.found && [...items.values()].find((i) => !i.bought && i.unit === p.unit && key(i.name) === key(p.name));
  if (hit) {
    const total = amount({ qty: Math.min(MAX_QTY, hit.qty + p.qty), unit: p.unit });
    const usedBy = current ? ` for <b>${esc(current)}</b>` : "";
    $("preview").innerHTML = `Adds to <b>${esc(hit.name)}</b>${usedBy}: <b>${esc(total)}</b> in all`;
    return;
  }
  $("preview").innerHTML = p.found
    ? `Adds <b>${esc(amount(p))}</b> of <b>${esc(cap(p.name))}</b>${to}`
    : `Adds <b>${esc(cap(p.name))}</b>${to}, then asks how much`;
}
setRecipe(current);
input("aName").oninput = preview;
/** Adds an item, or adds to the same item already on the list (same name and unit, not yet bought). */
async function addItem(name: string, qty: number, unit: Unit): Promise<boolean> {
  const hit = [...items.entries()].find(([, i]) => !i.bought && i.unit === unit && key(i.name) === key(name));
  if (hit) {
    const [id, it] = hit;
    const before = { qty: it.qty, recipes: recs(it), parts: it.parts ?? null };
    const had = shares(it);
    const after = {
      qty: Math.min(MAX_QTY, it.qty + qty),
      recipes: current ? withRecipe(recs(it), current) : recs(it),
      // Soy sauce 2 for Adobo, then 3 for Sinigang: Adobo shows 2, Sinigang 3, Common 5 in all.
      parts: had && current ? addShare(had, current, qty) : null,
    };
    patchLocal(id, after);
    if (!(await send({ kind: "update", path: `items/${id}`, data: after }))) return false;
    const usedBy = after.recipes.length > 1 ? `, for ${after.recipes.join(", ")}` : "";
    toast(`${it.name}: now ${amount({ qty: after.qty, unit })}${usedBy}`, async () => {
      patchLocal(id, before);
      await send({ kind: "update", path: `items/${id}`, data: before });
    });
    return true;
  }
  return send({
    kind: "set",
    path: `items/${newId("i")}`,
    data: {
      name: cap(name),
      qty,
      unit,
      bought: false,
      createdAt: Date.now(),
      addedBy: me?.id ?? null,
      ...(current ? { recipes: [current] } : {}),
    },
  });
}
const cleared = () => {
  input("aName").value = "";
  preview();
  input("aName").focus();
};
let pending = "";
$("add").onsubmit = async (e) => {
  e.preventDefault();
  const p = parseItem(input("aName").value);
  if (!p.name) {
    input("aName").focus();
    return;
  }
  if (p.found) {
    if (await addItem(p.name, p.qty, p.unit)) cleared();
    return;
  }
  pending = p.name;
  $("qT").textContent = cap(p.name);
  input("qQty").value = "1";
  $<HTMLSelectElement>("qUnit").value = "pcs";
  dialog("qDlg").showModal();
  input("qQty").focus();
  input("qQty").select();
};
$("qForm").onsubmit = async (e) => {
  e.preventDefault();
  const unit = $<HTMLSelectElement>("qUnit").value as Unit;
  dialog("qDlg").close();
  if (await addItem(pending, num(input("qQty").value) || 1, unit)) cleared();
};

/* ———— dragging an item to another recipe (pointer events, so it works by touch too) ———— */

let drag: { id: string; li: HTMLElement; ghost: HTMLElement; dy: number; over: HTMLElement | null } | null = null;
let stale = false;
let scrollTimer: ReturnType<typeof setInterval> | undefined;
let lastY = 0;

function dragOver(y: number) {
  if (!drag) return;
  lastY = y;
  drag.ghost.style.transform = `translateY(${y - drag.dy}px)`;
  const el = document.elementFromPoint(innerWidth / 2, y);
  const sec = el?.closest<HTMLElement>("section.grp") ?? null;
  if (sec !== drag.over) {
    drag.over?.classList.remove("drop");
    sec?.classList.add("drop");
    drag.over = sec;
  }
}
$("todo").addEventListener("pointerdown", (e) => {
  const grip = (e.target as HTMLElement).closest<HTMLElement>(".grip");
  const li = grip?.closest<HTMLElement>("li[data-id]");
  if (!grip || !li || drag || e.button !== 0) return;
  e.preventDefault();
  const box = li.getBoundingClientRect();
  const ghost = li.cloneNode(true) as HTMLElement;
  ghost.classList.add("ghostrow");
  ghost.style.cssText = `top:0;left:${box.left}px;width:${box.width}px`;
  document.body.append(ghost);
  li.classList.add("dragging");
  drag = { id: li.dataset.id ?? "", li, ghost, dy: e.clientY - box.top, over: null };
  grip.setPointerCapture(e.pointerId);
  dragOver(e.clientY);
  // Near the top or bottom edge, the page scrolls so a long list can be crossed.
  scrollTimer = setInterval(() => {
    const edge = 72;
    const bottom = innerHeight - $("bar").offsetHeight;
    const step = lastY < edge ? -12 : lastY > bottom - edge ? 12 : 0;
    if (step) {
      scrollBy(0, step);
      dragOver(lastY);
    }
  }, 16);
});
$("todo").addEventListener("pointermove", (e) => {
  if (drag) dragOver(e.clientY);
});
async function endDrag(drop: boolean) {
  if (!drag) return;
  const { id, li, ghost, over } = drag;
  clearInterval(scrollTimer);
  ghost.remove();
  li.classList.remove("dragging");
  over?.classList.remove("drop");
  drag = null;
  const it = items.get(id);
  const to = over?.dataset.recipe || null;
  const moves = drop && it && over && (home(it) ? key(home(it) ?? "") : null) !== (to ? key(to) : null);
  if (stale || !moves) {
    stale = false;
    render();
  }
  if (moves && it) {
    const before = recs(it);
    patchLocal(id, { recipes: to ? [to] : [] });
    await send({ kind: "update", path: `items/${id}`, data: { recipes: to ? [to] : [] } });
    toast(`Moved ${it.name} to ${to ?? "Common"}`, async () => {
      patchLocal(id, { recipes: before });
      await send({ kind: "update", path: `items/${id}`, data: { recipes: before } });
    });
  }
}
$("todo").addEventListener("pointerup", () => void endDrag(true));
$("todo").addEventListener("pointercancel", () => void endDrag(false));

/* ———— choosing the recipe to add to ———— */

/** The recipe sheet chooses where new items go, or, in sort mode, where the picked items go. */
function openPicker(title: string) {
  const list = recipeNames();
  const mark = sorting ? null : current;
  if (current && !list.some((r) => key(r) === key(current ?? ""))) list.push(current);
  $("rT").textContent = title;
  $("rList").innerHTML = [...list, ""]
    .map(
      (r) =>
        `<button type="button" class="ghost${!sorting && (r || null) === mark ? " on" : ""}" data-pick="${esc(r)}">${esc(r || "Common")}</button>`,
    )
    .join("");
  input("rNew").value = "";
  dialog("rDlg").showModal();
}
$("rBtn").onclick = () => openPicker("Add items to");
function chosen(r: string | null) {
  dialog("rDlg").close();
  if (sorting) return void sortInto(r);
  setRecipe(r);
  input("aName").focus();
}
$("rList").onclick = (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-pick]");
  if (b) chosen(b.dataset.pick || null);
};
$("rForm").onsubmit = (e) => {
  e.preventDefault();
  const r = pickRecipe(input("rNew").value);
  if (!r) return input("rNew").focus();
  chosen(r);
};

/* ———— merging an item listed twice into one, kept by the oldest row ———— */

$("dupes").onclick = async (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-merge]");
  const list = shownDupes[Number(b?.dataset.merge)];
  const [keep, ...rest] = list ?? [];
  if (!keep || !rest.length) return;
  const [keepId, kept] = keep;
  const all = [keep, ...rest];
  const split = all.every(([, i]) => shares(i))
    ? all.reduce<Parts>((p, [, i]) => Object.entries(shares(i) ?? {}).reduce((q, [r, n]) => addShare(q, r, n), p), {})
    : null;
  const after = {
    qty: mergedQty(all),
    recipes: rest.reduce((l, [, i]) => recs(i).reduce(withRecipe, l), recs(kept)),
    parts: split,
  };
  patchLocal(keepId, after);
  for (const [id] of rest) baseItems.delete(id);
  refresh();
  await send({ kind: "update", path: `items/${keepId}`, data: after });
  for (const [id] of rest) await send({ kind: "delete", path: `items/${id}` });
  toast(`${kept.name}: one item, ${amount({ qty: after.qty, unit: kept.unit })}`, async () => {
    const back = { qty: kept.qty, recipes: recs(kept), parts: kept.parts ?? null };
    patchLocal(keepId, back);
    await send({ kind: "update", path: `items/${keepId}`, data: back });
    for (const [id, i] of rest) await send({ kind: "set", path: `items/${id}`, data: { ...i } });
  });
};

/* ———— sort mode: pick items from the list, then add them to a recipe in one go ———— */

let sorting = false;
const picked = new Set<string>();
function sortBar() {
  document.body.classList.toggle("sorting", sorting);
  $("add").hidden = sorting;
  $("sortBar").hidden = !sorting;
  $("sortBtn").textContent = sorting ? "Done sorting" : "Sort into recipes";
  $("sortN").textContent = picked.size ? `${plural(picked.size, "item")} picked` : "Tap the items for one recipe";
  $<HTMLButtonElement>("sortGo").disabled = !picked.size;
}
function setSorting(on: boolean) {
  sorting = on;
  picked.clear();
  sortBar();
  render();
}
$("sortBtn").onclick = () => setSorting(!sorting);
$("sortDone").onclick = () => setSorting(false);
$("sortGo").onclick = () => openPicker(`Add ${plural(picked.size, "item")} to`);
/** A recipe joins each picked item's recipes; Common takes every recipe off them. */
async function sortInto(r: string | null) {
  const moves = [...picked].flatMap((id) => {
    const it = items.get(id);
    return it ? [{ id, before: recs(it), after: r ? withRecipe(recs(it), r) : [] }] : [];
  });
  picked.clear();
  for (const m of moves) patchLocal(m.id, { recipes: m.after });
  sortBar();
  for (const m of moves) await send({ kind: "update", path: `items/${m.id}`, data: { recipes: m.after } });
  toast(`${plural(moves.length, "item")} to ${r ?? "Common"}`, async () => {
    for (const m of moves) {
      patchLocal(m.id, { recipes: m.before });
      await send({ kind: "update", path: `items/${m.id}`, data: { recipes: m.before } });
    }
  });
}

/* ———— editing an item ———— */

let editing = "";
function openEdit(id: string) {
  const it = items.get(id);
  if (!it) return;
  editing = id;
  input("eName").value = it.name;
  input("eQty").value = String(it.qty);
  $<HTMLSelectElement>("eUnit").value = it.unit;
  input("eRecipe").value = recs(it).join(", ");
  $("recipes").innerHTML = recipeNames()
    .map((r) => `<option value="${esc(r)}"></option>`)
    .join("");
  dialog("eDlg").showModal();
}
$("eForm").onsubmit = async (e) => {
  e.preventDefault();
  const id = editing;
  const name = input("eName").value.trim();
  if (!items.has(id) || !name) return;
  dialog("eDlg").close();
  await send({
    kind: "update",
    path: `items/${id}`,
    data: {
      name,
      qty: num(input("eQty").value) || 1,
      unit: $<HTMLSelectElement>("eUnit").value,
      recipes: pickRecipes(input("eRecipe").value),
    },
  });
};
$("eDel").onclick = async () => {
  const id = editing;
  const it = items.get(id);
  dialog("eDlg").close();
  if (!it) return;
  const copy = { ...it };
  if (await send({ kind: "delete", path: `items/${id}` }))
    toast(`Deleted ${it.name}`, () => send({ kind: "set", path: `items/${id}`, data: copy }));
};

/* ———— ticking: one tap either way ———— */

document.addEventListener("click", (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
  if (!el) return;
  const li = el.closest<HTMLElement>("li");
  if (el.dataset.act === "trip") return openTrip(li?.dataset.trip ?? "");
  if (el.dataset.act === "rcp") {
    setRecipe(el.dataset.recipe || null);
    return input("aName").focus();
  }
  const id = li?.dataset.id ?? "";
  const it = items.get(id);
  if (!it) return;
  if (el.dataset.act === "edit") return openEdit(id);
  if (sorting) {
    if (it.bought) return;
    if (!picked.delete(id)) picked.add(id);
    sortBar();
    return render();
  }
  void send({
    kind: "update",
    path: `items/${id}`,
    data: it.bought
      ? { bought: false, boughtAt: null, boughtBy: null }
      : { bought: true, boughtAt: Date.now(), boughtBy: me?.id ?? null },
  });
});

/* ———— checkout: one receipt total, then the cart is cleared ———— */

$("checkout").onclick = () => {
  const n = [...items.values()].filter((i) => i.bought).length;
  if (!n) return;
  $("cP").textContent = `Saves the trip and clears ${plural(n, "item")} from the cart.`;
  input("cAmt").value = "";
  dialog("cDlg").showModal();
};
$("cForm").onsubmit = async (e) => {
  e.preventDefault();
  const gone = [...items.entries()].filter(([, i]) => i.bought);
  dialog("cDlg").close();
  if (!gone.length) return;
  const tripId = newId("t");
  const trip = {
    amount: num(input("cAmt").value),
    at: Date.now(),
    by: me?.id ?? null,
    count: gone.length,
    items: gone.map(([, i]) => `${amount(i)} ${i.name}`).slice(0, 200),
  };
  if (!(await send({ kind: "set", path: `trips/${tripId}`, data: trip }))) return;
  for (const [id] of gone) if (!(await send({ kind: "delete", path: `items/${id}` }))) break;
  toast(`Trip saved, ${plural(gone.length, "item")} cleared`, async () => {
    for (const [id, i] of gone) await send({ kind: "set", path: `items/${id}`, data: { ...i } });
    await send({ kind: "delete", path: `trips/${tripId}` });
  });
};

/* ———— fixing a trip's total ———— */

let tripEditing = "";
function openTrip(id: string) {
  const t = trips.get(id);
  if (!t) return;
  tripEditing = id;
  $("tT").textContent = `Trip on ${dayF.format(t.at)}`;
  input("tAmt").value = t.amount == null ? "" : String(t.amount);
  dialog("tDlg").showModal();
}
$("tForm").onsubmit = async (e) => {
  e.preventDefault();
  const id = tripEditing;
  dialog("tDlg").close();
  if (trips.has(id)) await send({ kind: "update", path: `trips/${id}`, data: { amount: num(input("tAmt").value) } });
};
$("tDel").onclick = async () => {
  const id = tripEditing;
  const t = trips.get(id);
  dialog("tDlg").close();
  if (!t) return;
  const copy = { ...t };
  if (await send({ kind: "delete", path: `trips/${id}` }))
    toast("Trip deleted", () => send({ kind: "set", path: `trips/${id}`, data: copy }));
};

try {
  const cached = JSON.parse(localStorage.getItem(S_KEY) ?? "null") as State | null;
  if (cached?.me) {
    applyState(cached);
    ready = true;
    showApp();
    refresh();
    if (queue.length) flushSoon(0);
  }
} catch {}
void poll();
