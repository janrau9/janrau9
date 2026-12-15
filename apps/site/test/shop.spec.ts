import { readFileSync } from "node:fs";
import { type APIRequestContext, expect, type Route, test } from "@playwright/test";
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

    // Signal lost in the store: the tick shows at once and waits. (Requests here pass through
    // route.fetch for the CSP, which setOffline does not reach, so the network is cut by route.)
    const noSignal = (route: Route) => route.abort("internetdisconnected");
    await page.route("**/shop/api/**", noSignal);
    await chicken.locator(".row").click();
    await expect(page.locator("#status")).toContainText("No signal. 1 change waiting");
    await expect(page.locator("#done")).toContainText("Chicken thighs");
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
    await expect(page.locator("#done li")).toHaveCount(0);
    await expect(page.locator("#sub")).toContainText("Spent ₱458.50 over 1 trip");

    // Nothing widens a phone screen.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    expect(errors).toEqual([]);
  });
});
