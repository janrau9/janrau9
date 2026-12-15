/**
 * The shopping list page. One change is one op on one document (an item or a trip). Changes
 * go to /shop/api/ops; a change that cannot get through waits in a queue kept on this phone
 * and is sent, in order, when the signal returns. Everyone else's changes arrive by polling
 * /shop/api/state every few seconds while the page is open.
 */
import { parseItem, UNITS, type Unit } from "../lib/shop-parse";

type Item = {
  name: string;
  qty: number;
  unit: Unit;
  bought: boolean;
  createdAt: number;
  addedBy: string | null;
  boughtAt: number | null;
  boughtBy: string | null;
  /** The recipe the item is grouped under; none means "Common". */
  recipe?: string;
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

function overlay<T>(base: Map<string, T>, col: string): Map<string, T> {
  const m = new Map(base);
  for (const o of queue) {
    const [c, id = ""] = o.path.split("/");
    if (c !== col) continue;
    if (o.kind === "delete") m.delete(id);
    else if (o.kind === "set") m.set(id, o.data as T);
    else if (m.has(id)) m.set(id, { ...m.get(id), ...o.data } as T);
  }
  return m;
}

function refresh() {
  items = overlay(baseItems, "items");
  trips = overlay(baseTrips, "trips");
  if (queue.length) status(`No signal. ${plural(queue.length, "change")} waiting, saved when you're back online.`);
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

async function send(op: Op): Promise<boolean> {
  if (!queue.length) {
    try {
      await api("/shop/api/ops", op);
      pollSoon(0);
      return true;
    } catch (e) {
      if (fatal(e)) return false;
    }
  }
  queue.push(op);
  saveQ();
  refresh();
  flushSoon(0);
  return true;
}

let flushing = false;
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
        backoff = Math.min(backoff * 2, 30000);
        refresh();
        flushSoon();
        return;
      }
    }
    queue.shift();
    saveQ();
  }
  flushing = false;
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
  baseItems = new Map((s.items ?? []).map(({ id, ...d }) => [id, d]));
  baseTrips = new Map((s.trips ?? []).map(({ id, ...d }) => [id, d]));
  version = s.v;
  $("meName").textContent = `Logged in as ${me.name}`;
}
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const s = await api<State>(`/shop/api/state${version >= 0 ? `?v=${version}` : ""}`);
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

function row(id: string, it: Item, grip = false) {
  const bits = [amount(it)];
  if (it.bought && it.recipe) bits.push(it.recipe);
  if (it.bought && it.boughtBy) bits.push(`by ${who(it.boughtBy)}`);
  else if (!it.bought && it.addedBy && it.addedBy !== me?.id) bits.push(`from ${who(it.addedBy)}`);
  return `<li class="${it.bought ? "done" : ""}" data-id="${esc(id)}">
    <button class="row" data-act="tick" aria-pressed="${it.bought}">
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
  for (const it of items.values()) {
    if (!it.recipe) continue;
    const k = it.recipe.toLowerCase();
    const seen = first.get(k);
    if (!seen || it.createdAt < seen[1]) first.set(k, [it.recipe, it.createdAt]);
  }
  return [...first.values()].sort((a, b) => a[1] - b[1]).map(([n]) => n);
}
/** A typed recipe name, cleaned, and matched to one already on the list so "adobo" joins "Adobo". */
function pickRecipe(raw: string): string | null {
  const n = raw.replace(/\s+/g, " ").trim().slice(0, 40);
  if (!n) return null;
  return recipeNames().find((r) => r.toLowerCase() === n.toLowerCase()) ?? cap(n);
}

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
  $("rBtn").innerHTML = `Adding to <b>${esc(r ?? "Common")}</b>`;
  $("rBtn").classList.toggle("on", !!r);
  preview();
}

function group(todo: [string, Item][]) {
  if (!todo.some(([, i]) => i.recipe)) return `<ul>${todo.map(([id, i]) => row(id, i)).join("")}</ul>`;
  const groups = new Map<string, [string, Item][]>();
  for (const r of recipeNames()) groups.set(r.toLowerCase(), []);
  const other: [string, Item][] = [];
  for (const e of todo) (e[1].recipe ? groups.get(e[1].recipe.toLowerCase()) : other)?.push(e);
  const names = new Map(recipeNames().map((r) => [r.toLowerCase(), r]));
  const part = (name: string | null, list: [string, Item][]) =>
    `<section class="grp" data-recipe="${esc(name ?? "")}"><h3><span>${esc(name ?? "Common")} <i>${list.length}</i></span><button class="link" type="button" data-act="rcp" data-recipe="${esc(name ?? "")}" aria-label="Add items to ${esc(name ?? "Common")}">Add here</button></h3><ul>${
      list.length ? list.map(([id, i]) => row(id, i, true)).join("") : `<li class="empty">Drag items here</li>`
    }</ul></section>`;
  return [
    ...[...groups.entries()].filter(([, l]) => l.length).map(([k, l]) => part(names.get(k) ?? k, l)),
    part(null, other),
  ].join("");
}

function render() {
  if (drag) {
    stale = true;
    return;
  }
  const all = [...items.entries()];
  const todo = all.filter(([, i]) => !i.bought).sort((a, b) => a[1].createdAt - b[1].createdAt);
  const done = all.filter(([, i]) => i.bought).sort((a, b) => (b[1].boughtAt ?? 0) - (a[1].boughtAt ?? 0));
  const tl = [...trips.entries()].sort((a, b) => b[1].at - a[1].at);
  const spent = tl.reduce((s, [, t]) => s + (t.amount ?? 0), 0);
  const active = document.activeElement as HTMLElement | null;
  const focusId = active?.closest<HTMLElement>("li[data-id]")?.dataset.id;
  const focusAct = active?.dataset.act;
  $("todo").innerHTML = todo.length
    ? group(todo)
    : `<p class="empty">${ready ? "All done. Add something below." : "Loading…"}</p>`;
  $("done").innerHTML = done.map(([id, i]) => row(id, i)).join("");
  $("trips").innerHTML = tl.map(([id, t]) => tripRow(id, t)).join("");
  $("left").textContent = plural(todo.length, "item");
  $("sub").textContent = !ready
    ? "Loading…"
    : tl.length
      ? `Spent ${peso.format(spent)} over ${plural(tl.length, "trip")}`
      : "Nothing spent yet";
  $("gotH").hidden = !done.length;
  $("gotT").textContent = `In the cart (${done.length})`;
  $("tripH").hidden = !tl.length;
  if (focusId && focusAct)
    document.querySelector<HTMLElement>(`li[data-id="${CSS.escape(focusId)}"] [data-act="${focusAct}"]`)?.focus();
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

const HINT = "Try “2 kg rice” or “eggs x6”";
function preview() {
  const v = input("aName").value;
  if (!v.trim()) {
    $("preview").textContent = HINT;
    return;
  }
  const p = parseItem(v);
  const to = current ? ` to <b>${esc(current)}</b>` : "";
  $("preview").innerHTML = p.found
    ? `Adds <b>${esc(amount(p))}</b> of <b>${esc(cap(p.name))}</b>${to}`
    : `Adds <b>${esc(cap(p.name))}</b>${to}, then asks how much`;
}
setRecipe(current);
input("aName").oninput = preview;
const addItem = (name: string, qty: number, unit: Unit) =>
  send({
    kind: "set",
    path: `items/${newId("i")}`,
    data: {
      name: cap(name),
      qty,
      unit,
      bought: false,
      createdAt: Date.now(),
      addedBy: me?.id ?? null,
      ...(current ? { recipe: current } : {}),
    },
  });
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
  if (stale || !drop || !it || !over || (it.recipe ?? null) === to) {
    stale = false;
    render();
  }
  if (drop && it && over && (it.recipe ?? null) !== to) {
    const { recipe: _, ...rest } = it;
    baseItems.set(id, to ? { ...rest, recipe: to } : rest); // shown at once; the next poll confirms it
    refresh();
    await send({ kind: "update", path: `items/${id}`, data: { recipe: to } });
    toast(`Moved ${it.name} to ${to ?? "Common"}`, () =>
      send({ kind: "update", path: `items/${id}`, data: { recipe: it.recipe ?? null } }),
    );
  }
}
$("todo").addEventListener("pointerup", () => void endDrag(true));
$("todo").addEventListener("pointercancel", () => void endDrag(false));

/* ———— choosing the recipe to add to ———— */

$("rBtn").onclick = () => {
  const list = recipeNames();
  if (current && !list.some((r) => r.toLowerCase() === current?.toLowerCase())) list.push(current);
  $("rList").innerHTML = [...list, ""]
    .map(
      (r) =>
        `<button type="button" class="ghost${(r || null) === current ? " on" : ""}" data-pick="${esc(r)}">${esc(r || "Common")}</button>`,
    )
    .join("");
  input("rNew").value = "";
  dialog("rDlg").showModal();
};
$("rList").onclick = (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-pick]");
  if (!b) return;
  setRecipe(b.dataset.pick || null);
  dialog("rDlg").close();
  input("aName").focus();
};
$("rForm").onsubmit = (e) => {
  e.preventDefault();
  const r = pickRecipe(input("rNew").value);
  if (!r) return input("rNew").focus();
  setRecipe(r);
  dialog("rDlg").close();
  input("aName").focus();
};

/* ———— editing an item ———— */

let editing = "";
function openEdit(id: string) {
  const it = items.get(id);
  if (!it) return;
  editing = id;
  input("eName").value = it.name;
  input("eQty").value = String(it.qty);
  $<HTMLSelectElement>("eUnit").value = it.unit;
  input("eRecipe").value = it.recipe ?? "";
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
      recipe: pickRecipe(input("eRecipe").value),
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
  }
} catch {}
void poll();
