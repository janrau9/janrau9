import { readFileSync } from "node:fs";
import { type APIRequestContext, expect, type Page, type Route, test } from "@playwright/test";
import { parseItem } from "../src/lib/shop-parse";

// The family shopping list at /shop. scripts/seed-local.mjs adds 'Test Mama' with code 424242
// and empties the list. One shared list, so these run in order.
test.describe.configure({ mode: "serial" });

const CODE = "424242";
/** Each test logs in from its own pretend network, so the guess limit of one never blocks another. */
let net = 0;
const from = () => ({ "cf-connecting-ip": `203.0.113.${++net}` });

async function loggedIn(request: APIRequestContext) {
  const res = await request.post("/shop/api/login", { data: { code: CODE }, headers: from() });
  expect(res.status()).toBe(200);
  return res;
}

test.describe("typed amounts", () => {
  const cases: [string, string, number, string, boolean][] = [
    ["2 kg rice", "rice", 2, "kg", true],
    ["2kg rice", "rice", 2, "kg", true],
    ["rice 2kg", "rice", 2, "kg", true],
    ["rice 2 kg", "rice", 2, "kg", true],
    ["6 eggs", "eggs", 6, "pcs", true],
    ["eggs x6", "eggs", 6, "pcs", true],
    ["eggs 6x", "eggs", 6, "pcs", true],
    ["x6 eggs", "eggs", 6, "pcs", true],
    ["1,5 kg chicken", "chicken", 1.5, "kg", true],
    ["1.5L coke", "coke", 1.5, "L", true],
    ["½ kg calamansi", "calamansi", 0.5, "kg", true],
    ["1/2 kg garlic", "garlic", 0.5, "kg", true],
    ["2 kilos of pork", "pork", 2, "kg", true],
    ["3 Packs noodles", "noodles", 3, "pack", true],
    ["500ml cream", "cream", 500, "mL", true],
    ["2 cans tuna", "tuna", 2, "can", true],
    ["tuna 2 cans", "tuna", 2, "can", true],
    ["  2   kg   brown   rice ", "brown rice", 2, "kg", true],
    // Never split: no amount, or not one the list understands.
    ["rice", "rice", 1, "pcs", false],
    ["7up", "7up", 1, "pcs", false],
    ["7up 2", "7up 2", 1, "pcs", false],
    ["vitamin b12", "vitamin b12", 1, "pcs", false],
    ["iphone 15", "iphone 15", 1, "pcs", false],
    ["can tuna", "can tuna", 1, "pcs", false],
    ["2 kg", "2 kg", 1, "pcs", false],
    ["0 eggs", "0 eggs", 1, "pcs", false],
    ["99999 eggs", "99999 eggs", 1, "pcs", false],
  ];
  for (const [input, name, qty, unit, found] of cases)
    test(JSON.stringify(input), () => {
      expect(parseItem(input)).toEqual({ name, qty, unit, found });
    });
});

test.describe("the list's API", () => {
  test("refuses a phone without a session", async ({ request }) => {
    expect((await request.get("/shop/api/state")).status()).toBe(401);
    const op = { kind: "delete", path: "items/x" };
    expect((await request.post("/shop/api/ops", { data: op })).status()).toBe(401);
  });

  test("a wrong code is refused, the right one gives a session", async ({ playwright, baseURL }) => {
    const request = await playwright.request.newContext({ baseURL: baseURL ?? "" });
    const headers = from();
    expect((await request.post("/shop/api/login", { data: { code: "000001" }, headers })).status()).toBe(401);
    const ok = await request.post("/shop/api/login", { data: { code: CODE }, headers });
    expect(ok.status()).toBe(200);
    expect(ok.headers()["set-cookie"]).toMatch(
      /shop_session=[0-9a-f]{64}; Path=\/shop; HttpOnly; Secure; SameSite=Lax/,
    );
    const state = await (await request.get("/shop/api/state")).json();
    expect(state.me).toEqual({ id: "mtest", name: "Test Mama" });
    await expect((await request.get(`/shop/api/state?v=${state.v}`)).json()).resolves.toEqual({
      v: state.v,
      same: true,
    });
    await request.dispose();
  });

  test("guessing stops after 10 wrong codes from one network", async ({ request }) => {
    const headers = from();
    for (let i = 0; i < 10; i++)
      expect((await request.post("/shop/api/login", { data: { code: "999999" }, headers })).status()).toBe(401);
    // Even the right code waits now.
    expect((await request.post("/shop/api/login", { data: { code: CODE }, headers })).status()).toBe(429);
  });

  test("add, change and delete an item", async ({ request }) => {
    await loggedIn(request);
    const item = { name: "Rice", qty: 2, unit: "kg", bought: false, createdAt: 1, addedBy: "mtest" };
    expect((await request.post("/shop/api/ops", { data: { kind: "set", path: "items/api1", data: item } })).ok()).toBe(
      true,
    );
    const tick = { bought: true, boughtAt: 2, boughtBy: "mtest" };
    expect(
      (await request.post("/shop/api/ops", { data: { kind: "update", path: "items/api1", data: tick } })).ok(),
    ).toBe(true);
    let state = await (await request.get("/shop/api/state")).json();
    expect(state.items).toContainEqual({ id: "api1", ...item, ...tick });
    expect((await request.post("/shop/api/ops", { data: { kind: "delete", path: "items/api1" } })).ok()).toBe(true);
    state = await (await request.get("/shop/api/state")).json();
    expect(state.items.find((i: { id: string }) => i.id === "api1")).toBeUndefined();
    // A tick queued on a phone after someone else deleted the item changes nothing and is not an error.
    expect(
      (await request.post("/shop/api/ops", { data: { kind: "update", path: "items/api1", data: tick } })).ok(),
    ).toBe(true);
  });

  test("recipes are kept tidy; none means Common", async ({ request }) => {
    await loggedIn(request);
    const post = (kind: string, data: unknown) =>
      request.post("/shop/api/ops", { data: { kind, path: "items/r1", data } });
    const item = { name: "Soy sauce", qty: 1, unit: "bottle", bought: false, createdAt: 1 };
    const find = async () =>
      (await (await request.get("/shop/api/state")).json()).items.find((i: { id: string }) => i.id === "r1");
    expect((await post("set", { ...item, recipes: ["  Chicken   adobo ", "chicken ADOBO", "Sinigang", 7] })).ok()).toBe(
      true,
    );
    expect((await find()).recipes).toEqual(["Chicken adobo", "Sinigang"]);
    expect((await post("update", { recipes: [] })).ok()).toBe(true);
    expect(await find()).not.toHaveProperty("recipes");
    expect((await post("update", { recipes: ["x".repeat(60)] })).ok()).toBe(true);
    expect((await find()).recipes[0]).toHaveLength(40);
    // A shared item's split is kept only while it matches its recipes and adds up to the total.
    expect(
      (await post("set", { ...item, qty: 3, recipes: ["Adobo", "Sinigang"], parts: { adobo: 1, Sinigang: 2 } })).ok(),
    ).toBe(true);
    expect((await find()).parts).toEqual({ Adobo: 1, Sinigang: 2 });
    expect((await post("update", { qty: 4 })).ok()).toBe(true);
    expect(await find()).not.toHaveProperty("parts");
    expect((await post("update", { qty: 3, parts: { Adobo: 1, Sinigang: 2, Pancit: 1 } })).ok()).toBe(true);
    expect(await find()).not.toHaveProperty("parts");
    // An item saved by the first release, with one `recipe`, reads as a list on its next change.
    expect((await post("set", { ...item, recipe: "Adobo" })).ok()).toBe(true);
    expect((await post("update", { bought: true })).ok()).toBe(true);
    const old = await find();
    expect(old.recipes).toEqual(["Adobo"]);
    expect(old).not.toHaveProperty("recipe");
    expect((await request.post("/shop/api/ops", { data: { kind: "delete", path: "items/r1" } })).ok()).toBe(true);
  });

  test("refuses bad changes", async ({ request }) => {
    await loggedIn(request);
    const post = (data: unknown) => request.post("/shop/api/ops", { data });
    const good = { name: "Eggs", qty: 6, unit: "pcs", bought: false, createdAt: 1 };
    expect((await post({ kind: "set", path: "items/x", data: { ...good, unit: "tons" } })).status()).toBe(400);
    expect((await post({ kind: "set", path: "items/x", data: { ...good, qty: 0 } })).status()).toBe(400);
    expect((await post({ kind: "set", path: "items/x", data: { ...good, name: " " } })).status()).toBe(400);
    expect((await post({ kind: "set", path: "users/x", data: good })).status()).toBe(400);
    expect((await post({ kind: "set", path: "items/../x", data: good })).status()).toBe(400);
    expect((await post({ kind: "drop", path: "items/x" })).status()).toBe(400);
    const elsewhere = await request.post("/shop/api/ops", {
      data: { kind: "delete", path: "items/x" },
      headers: { origin: "https://evil.example" },
    });
    expect(elsewhere.status()).toBe(403);
  });
});

/** Changes this phone has not yet saved to the server. */
const waitingOn = (page: Page) =>
  page.evaluate(() => (JSON.parse(localStorage.getItem("shop-queue-v1") ?? "[]") as unknown[]).length);

test.describe("the page", () => {
  // astro preview ignores public/_headers, so apply the production CSP here (as csp.spec.ts does).
  const CSP = readFileSync(new URL("../public/_headers", import.meta.url), "utf8").match(
    /Content-Security-Policy: (.+)/,
  )?.[1];

  test("log in, add by typing, tick, check out, and survive losing signal", async ({ page }) => {
    expect(CSP).toBeTruthy();
    await page.route("**/*", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": CSP ?? "" } });
    });
    const errors: string[] = [];
    page.on(
      "console",
      (m) => m.type() === "error" && !m.text().includes("Failed to load resource") && errors.push(m.text()),
    );
    await page.setViewportSize({ width: 360, height: 640 });
    await page.setExtraHTTPHeaders(from());

    await page.goto("/shop");
    await page.fill("#code", "111111");
    await page.click("#codeBtn");
    await expect(page.locator("#codeMsg")).toHaveText(/doesn't work/);
    await page.fill("#code", CODE);
    await page.click("#codeBtn");
    await expect(page.locator("#meName")).toHaveText("Logged in as Test Mama");

    // Typed amount: straight in, no question.
    await page.fill("#aName", "1.5kg chicken thighs");
    await expect(page.locator("#preview")).toHaveText("Adds 1.5 kg of Chicken thighs");
    await page.press("#aName", "Enter");
    await expect(page.locator("#qDlg")).not.toBeVisible();
    const chicken = page.locator("li", { hasText: "Chicken thighs" });
    await expect(chicken).toContainText("1.5 kg");

    // No amount: asks.
    await page.fill("#aName", "Coke Zero");
    await page.press("#aName", "Enter");
    await expect(page.locator("#qDlg")).toBeVisible();
    await page.keyboard.type("2");
    await page.selectOption("#qUnit", "bottle");
    await page.click("#qBtn");
    await expect(page.locator("li", { hasText: "Coke Zero" })).toContainText("2 bottles");

    // A tick shows at once, before the server has answered; untick the same way.
    const slow = async (route: Route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    };
    await page.route("**/shop/api/ops", slow);
    const coke = page.locator("li", { hasText: "Coke Zero" });
    await coke.locator(".row").click();
    await expect(coke).toHaveClass(/done/, { timeout: 400 });
    await coke.locator(".row").click();
    await expect(coke).not.toHaveClass(/done/, { timeout: 400 });
    await page.unroute("**/shop/api/ops", slow);
    // Both changes reach the server in order, and the waiting queue on this phone empties.
    await expect.poll(() => waitingOn(page), { timeout: 10_000 }).toBe(0);
    const server = await (await page.request.get("/shop/api/state")).json();
    expect(server.items.find((i: { name: string }) => i.name === "Coke Zero")?.bought).toBe(false);
    await expect(coke).not.toHaveClass(/done/);
    await expect(page.locator("#status")).toBeEmpty();

    // Once saved, the tick stays: it never flips back while the list is fetched again.
    const slowState = async (route: Route) => {
      await new Promise((r) => setTimeout(r, 800));
      await route.continue();
    };
    await page.route("**/shop/api/state*", slowState);
    await page.evaluate(() => {
      const w = window as unknown as { flips: boolean[]; flipTimer: number };
      w.flips = [];
      w.flipTimer = setInterval(() => {
        const li = [...document.querySelectorAll("#todo li")].find((l) => l.textContent?.includes("Coke Zero"));
        w.flips.push(!!li?.classList.contains("done"));
      }, 15) as unknown as number;
    });
    await coke.locator(".row").click();
    await expect.poll(() => waitingOn(page), { timeout: 10_000 }).toBe(0);
    await page.waitForTimeout(1500); // the poll after the save lands
    const flips = await page.evaluate(() => {
      const w = window as unknown as { flips: boolean[]; flipTimer: number };
      clearInterval(w.flipTimer);
      return w.flips;
    });
    await page.unroute("**/shop/api/state*", slowState);
    expect(flips.slice(flips.indexOf(true))).not.toContain(false);
    await coke.locator(".row").click(); // untick again for what follows
    await expect.poll(() => waitingOn(page), { timeout: 10_000 }).toBe(0);

    // Signal lost in the store: the tick shows at once and waits. (Requests here pass through
    // route.fetch for the CSP, which setOffline does not reach, so the network is cut by route.)
    const noSignal = (route: Route) => route.abort("internetdisconnected");
    await page.route("**/shop/api/**", noSignal);
    await chicken.locator(".row").click();
    await expect(page.locator("#status")).toContainText("No signal. 1 change waiting");
    await expect(chicken).toHaveClass(/done/); // crossed out in place
    await page.reload(); // the waiting change survives closing the page
    await expect(page.locator("#status")).toContainText("No signal. 1 change waiting");
    await page.unroute("**/shop/api/**", noSignal);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.locator("#status")).toBeEmpty({ timeout: 15_000 });
    const saved = await (await page.request.get("/shop/api/state")).json();
    expect(saved.items.find((i: { name: string }) => i.name === "Chicken thighs")?.bought).toBe(true);

    // Checkout: one total, cart cleared, trip listed.
    await page.click("#checkout");
    await page.keyboard.type("458.50");
    await page.click("#cBtn");
    await expect(page.locator("#trips")).toContainText("₱458.50");
    await expect(page.locator("#todo li.done")).toHaveCount(0);
    await expect(page.locator("#checkout")).toBeHidden();
    await expect(page.locator("#sub")).toContainText("Spent ₱458.50 over 1 trip");

    // Nothing widens a phone screen.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    expect(errors).toEqual([]);
    // Changes save behind the screen: let the last ones reach the server before the next test.
    await expect.poll(() => waitingOn(page), { timeout: 10_000 }).toBe(0);
  });

  test("group items by recipe, and drag one to another group", async ({ page }) => {
    await page.route("**/*", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": CSP ?? "" } });
    });
    const errors: string[] = [];
    page.on(
      "console",
      (m) => m.type() === "error" && !m.text().includes("Failed to load resource") && errors.push(m.text()),
    );
    await page.setViewportSize({ width: 360, height: 640 });
    await page.setExtraHTTPHeaders(from());
    await page.goto("/shop");
    await page.fill("#code", CODE);
    await page.click("#codeBtn");
    await expect(page.locator("#meName")).toHaveText("Logged in as Test Mama");
    await expect(page.locator("#aName")).toHaveAttribute("placeholder", "Add to Common");
    await expect(page.locator("#preview")).toBeHidden(); // nothing typed, nothing said
    // Start from an empty list: the test before leaves an item behind.
    for (const { id } of (await (await page.request.get("/shop/api/state")).json()).items)
      await page.request.post("/shop/api/ops", { data: { kind: "delete", path: `items/${id}` } });
    await expect(page.locator("#todo")).toContainText("All done");

    // No recipes yet: one plain list.
    await page.fill("#aName", "6 eggs");
    await page.press("#aName", "Enter");
    await expect(page.locator("#todo li", { hasText: "Eggs" })).toBeVisible();
    await expect(page.locator("#todo .grp")).toHaveCount(0);

    // Pick a new recipe once; what is added next goes into it.
    await page.click("#rBtn");
    await page.fill("#rNew", "adobo");
    await page.press("#rNew", "Enter");
    await expect(page.locator("#aName")).toHaveAttribute("placeholder", "Add to Adobo");
    await page.fill("#aName", "1kg chicken");
    await expect(page.locator("#preview")).toHaveText("Adds 1 kg of Chicken to Adobo");
    await page.press("#aName", "Enter");
    await page.fill("#aName", "2 bottles soy sauce");
    await page.press("#aName", "Enter");
    const adobo = page.locator('.grp[data-recipe="Adobo"]');
    const common = page.locator('.grp[data-recipe=""]');
    await expect(adobo.locator("li")).toHaveCount(2);
    await expect(common.locator("li")).toHaveCount(1);
    await expect(common).toContainText("Eggs");

    // Typing the same recipe in other letters joins it, not a second "adobo".
    await page.click("#rBtn");
    await page.fill("#rNew", "ADOBO");
    await page.press("#rNew", "Enter");
    await expect(page.locator("#aName")).toHaveAttribute("placeholder", "Add to Adobo");

    // A group's "Add here" is the way to switch; the chosen group says so.
    await expect(adobo.locator(".here")).toHaveText("Adding here");
    await common.locator('[data-act="rcp"]').click();
    await expect(page.locator("#aName")).toHaveAttribute("placeholder", "Add to Common");
    await expect(common.locator(".here")).toHaveText("Adding here");
    await adobo.locator('[data-act="rcp"]').click();
    await expect(page.locator("#aName")).toHaveAttribute("placeholder", "Add to Adobo");

    // Drag eggs from Common into Adobo.
    const grip = common.locator("li", { hasText: "Eggs" }).locator(".grip");
    const from_ = await grip.boundingBox();
    const to = await adobo.locator("h3").boundingBox();
    if (!from_ || !to) throw new Error("no boxes");
    await page.mouse.move(from_.x + from_.width / 2, from_.y + from_.height / 2);
    await page.mouse.down();
    await page.mouse.move(from_.x, to.y + to.height / 2, { steps: 8 });
    await expect(adobo).toHaveClass(/drop/);
    await page.mouse.up();
    await expect(adobo.locator("li")).toHaveCount(3);
    await expect(common.locator("li.empty")).toHaveText("Drag items here");
    await expect(page.locator("#toastT")).toHaveText("Moved Eggs to Adobo");
    const saved = await (await page.request.get("/shop/api/state")).json();
    expect(saved.items.find((i: { name: string }) => i.name === "Eggs")?.recipes).toEqual(["Adobo"]);

    // The edit sheet moves it back: an empty recipe is Common.
    await adobo.locator("li", { hasText: "Eggs" }).locator(".pen").click();
    await expect(page.locator("#eRecipe")).toHaveValue("Adobo");
    await page.fill("#eRecipe", "");
    await page.click("#eForm .btn");
    await expect(common.locator("li", { hasText: "Eggs" })).toBeVisible();

    // A shared ingredient: the same item for a second recipe adds up into one row, in Common.
    await page.click("#rBtn");
    await page.fill("#rNew", "Sinigang");
    await page.press("#rNew", "Enter");
    await page.fill("#aName", "2 bottles soy sauce");
    await expect(page.locator("#preview")).toHaveText("Adds to Soy sauce for Sinigang: 4 bottles in all");
    await page.press("#aName", "Enter");
    await expect(page.locator("#toastT")).toHaveText("Soy sauce: now 4 bottles, for Adobo, Sinigang");
    // Common comes first, and each recipe shows the shared item too.
    await expect(page.locator("#todo .grp").first()).toHaveAttribute("data-recipe", "");
    const sinigang = page.locator('.grp[data-recipe="Sinigang"]');
    // Common shows the total and the split; each recipe shows what it needs.
    const soy = (g: typeof common) => g.locator("li[data-id]", { hasText: "Soy sauce" });
    await expect(soy(common)).toContainText("4 bottles · Adobo 2, Sinigang 2");
    await expect(soy(adobo)).toContainText("2 bottles · 4 bottles in all");
    await expect(soy(sinigang)).toContainText("2 bottles · 4 bottles in all");

    // Units that cannot be added up stay two rows, each pointing at the other.
    await page.fill("#aName", "1 pack soy sauce");
    await page.press("#aName", "Enter");
    await expect(sinigang.locator("li", { hasText: "1 pack" })).toContainText("also in Common");
    await expect(common.locator("li", { hasText: "4 bottles" })).toContainText("also in Sinigang");

    // Sort mode: pick items, then add them to a recipe in one go.
    await page.click("#sortBtn");
    await expect(page.locator("#add")).toBeHidden();
    await common.locator("li", { hasText: "Eggs" }).locator(".row").click();
    await expect(page.locator("#sortN")).toHaveText("1 item picked");
    await page.click("#sortGo");
    await expect(page.locator("#rT")).toHaveText("Add 1 item to");
    await page.click('#rList [data-pick="Sinigang"]');
    await expect(sinigang.locator("li", { hasText: "Eggs" })).toBeVisible();
    await expect(page.locator("#todo li", { hasText: "Eggs" })).not.toHaveClass(/done/);
    await page.click("#sortDone");
    await expect(page.locator("#add")).toBeVisible();
    const after = await (await page.request.get("/shop/api/state")).json();
    expect(after.items.find((i: { name: string }) => i.name === "Eggs")?.recipes).toEqual(["Sinigang"]);

    // One tick in Common crosses the shared item out in every recipe; it stays where it is.
    const shared = page.locator("#todo li[data-id]", { hasText: "4 bottles" });
    await common.locator("li", { hasText: "4 bottles" }).locator(".row").click();
    await expect(shared).toHaveCount(3);
    for (const li of await shared.all()) await expect(li).toHaveClass(/done/);
    await expect(page.locator("#checkout")).toHaveText("Checkout (1 ticked)");
    await expect(adobo.locator("h3 i")).toHaveText("1 left");
    // Unticking from inside a recipe works the same way.
    await adobo.locator("li", { hasText: "4 bottles" }).locator(".row").click();
    for (const li of await shared.all()) await expect(li).not.toHaveClass(/done/);
    await expect(page.locator("#checkout")).toBeHidden();

    // Rows logged apart before merging existed (the calamansi on the live list): one tap joins them.
    const c = { name: "Calamansi", unit: "kg", bought: false, addedBy: "mtest" };
    const put = (id: string, data: unknown) =>
      page.request.post("/shop/api/ops", { data: { kind: "set", path: `items/${id}`, data } });
    await put("cal1", { ...c, qty: 2, createdAt: Date.now(), recipes: ["Dinawis"] });
    await put("cal2", { ...c, qty: 1, createdAt: Date.now() + 1, recipes: ["Dinakdakan"] });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.locator("#dupes")).toHaveText(
      "Calamansi is listed twice: Dinawis 2 kg, Dinakdakan 1 kg. Merge into 3 kg",
    );
    await page.click("#dupes [data-merge]");
    await expect(page.locator("#dupes")).toBeEmpty();
    // Each recipe keeps what it asked for; Common shows the total.
    await expect(common.locator("li", { hasText: "Calamansi" })).toContainText("3 kg · Dinawis 2, Dinakdakan 1");
    const calIn = (r: string) => page.locator(`.grp[data-recipe="${r}"] li`, { hasText: "Calamansi" });
    await expect(calIn("Dinawis")).toContainText("2 kg · 3 kg in all");
    await expect(calIn("Dinakdakan")).toContainText("1 kg · 3 kg in all");
    // The page shows it at once; the server gets the update, then the delete.
    const calamansi = async () =>
      (await (await page.request.get("/shop/api/state")).json()).items
        .filter((i: { name: string }) => i.name === "Calamansi")
        .map((i: { qty: number; recipes: string[]; parts: unknown }) => ({
          qty: i.qty,
          recipes: i.recipes,
          parts: i.parts,
        }));
    await expect
      .poll(calamansi)
      .toEqual([{ qty: 3, recipes: ["Dinawis", "Dinakdakan"], parts: { Dinawis: 2, Dinakdakan: 1 } }]);

    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    expect(errors).toEqual([]);
    // Changes save behind the screen: let the last ones reach the server before the next test.
    await expect.poll(() => waitingOn(page), { timeout: 10_000 }).toBe(0);
  });
});
