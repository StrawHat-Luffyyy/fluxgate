import type { Page } from "@playwright/test";
import {
  expect,
  GATEWAY_URL,
  joinTeam,
  logIn,
  signUp,
  startServer,
  tenantIdOf,
  test,
  viaGateway,
  withDb,
} from "./support";

/** Everything React Query holds, found from the page as React left it: there is no other way in. */
const queryCache = (page: Page) =>
  page.evaluate(() => {
    interface Fiber {
      memoizedProps?: { client?: { getQueryCache?: () => Cache; getMutationCache?: () => Cache } };
      return: Fiber | null;
    }
    interface Cache {
      getAll: () => { state: unknown; options: { variables?: unknown } }[];
    }
    const element = document.querySelector("main")!;
    const fiberKey = Object.keys(element).find((key) => key.startsWith("__reactFiber$"))!;
    let fiber = (element as unknown as Record<string, Fiber | null>)[fiberKey];
    while (fiber && !fiber.memoizedProps?.client?.getQueryCache) fiber = fiber.return;
    const client = fiber!.memoizedProps!.client!;
    const states = (cache: Cache) => cache.getAll().map((entry) => entry.state);
    return JSON.stringify({
      queries: states(client.getQueryCache!()),
      mutations: states(client.getMutationCache!()),
    });
  });

/** The new secret, once. It is in the dialog and nowhere React Query could hand it out again. */
const takeSecret = async (page: Page) => {
  const box = page.getByTestId("one-time-secret");
  await expect(box).toHaveText(/^fg_live_[0-9a-f]{48}$/);
  const secret = (await box.textContent())!;
  const cache = await queryCache(page);
  expect(cache).toContain('"mutations":[{');
  expect(cache).not.toContain(secret);
  await page.getByRole("button", { name: "I have stored it" }).click();
  await expect(box).toHaveCount(0);
  expect(await page.content()).not.toContain(secret);
  return secret;
};

const hintOf = (secret: string) => `${secret.slice(0, 12)}...${secret.slice(-4)}`;

const createKey = async (page: Page, data: Record<string, unknown>) => {
  const res = await page.request.post(`${GATEWAY_URL}/keys`, { data });
  expect(res.status(), await res.text()).toBe(201);
  const { key, apiKey } = await res.json();
  return { id: key.id as string, secret: apiKey as string };
};

const createRoute = async (page: Page, targetUrl: string) => {
  const res = await page.request.post(`${GATEWAY_URL}/admin/routes`, { data: { pathPrefix: "/echo", targetUrl } });
  expect(res.status(), await res.text()).toBe(201);
};

const listedKeys = async (page: Page) =>
  (await (await page.request.get(`${GATEWAY_URL}/keys`)).json()).keys as {
    id: string;
    expiresAt: string | null;
    lastUsedAt: string | null;
    rateLimit: unknown;
  }[];

const rowOf = (page: Page, name: string, state: string) =>
  page.locator(`[data-testid="key-${name}"][data-state="${state}"]`);

/** Formatted in the browser, whose locale and time zone are the ones the page uses. */
const shownTime = (page: Page, iso: string) =>
  page.evaluate(
    (value) =>
      new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }),
    iso,
  );

test("creates a key, shows the secret once, and rotation and revocation really take effect", async ({
  page,
  request,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const upstream = await startServer(() => ({ status: 200 }));
  await logIn(page, await signUp(request, "keys"));

  // The key is exercised against a real route, so a working key means a 200.
  await page.goto("/routes");
  await page.getByRole("button", { name: "Create your first route" }).click();
  await page.getByLabel("Path prefix").fill("echo");
  await page.getByLabel("Target URL").fill(upstream.url);
  await page.getByRole("dialog").getByRole("button", { name: "Create route" }).click();
  await expect(page.getByTestId("route-/echo")).toBeVisible();

  await page.goto("/keys");
  await page.getByRole("button", { name: "Create your first key" }).click();

  // Validation runs before anything is sent.
  await page.getByRole("dialog").getByRole("button", { name: "Create key" }).click();
  await expect(page.getByText("Name the key after the client that will use it.")).toBeVisible();
  await page.getByLabel("Name").fill("billing-service");
  await page.getByLabel("Expires after (days)").fill("0");
  await page.getByRole("dialog").getByRole("button", { name: "Create key" }).click();
  await expect(page.getByText("Expiry must be between 1 and 3,650.")).toBeVisible();
  await page.getByLabel("Expires after (days)").fill("30");
  await page.getByRole("dialog").getByRole("button", { name: "Create key" }).click();

  const secretBox = page.getByTestId("one-time-secret");
  await expect(secretBox).toHaveText(/^fg_live_[0-9a-f]{48}$/);
  const secret = (await secretBox.textContent())!;

  await page.getByRole("button", { name: "Copy to clipboard" }).click();
  await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(secret);

  // Esc must not lose the only copy.
  await page.keyboard.press("Escape");
  await expect(secretBox).toBeVisible();

  await page.getByRole("button", { name: "I have stored it" }).click();
  await expect(secretBox).toHaveCount(0);

  // Once closed, the secret exists nowhere on the page, then or after a reload.
  const row = page.getByTestId("key-billing-service");
  await expect(row).toContainText(`${secret.slice(0, 12)}...${secret.slice(-4)}`);
  await expect(row).toContainText("Active");
  expect(await page.content()).not.toContain(secret);
  await page.reload();
  await expect(row).toBeVisible();
  expect(await page.content()).not.toContain(secret);

  expect(await viaGateway(request, secret, "/echo/ping")).toBe(200);

  // Rotation: the old key stops working as the new one starts. Neither that nor a grace
  // period is preselected, because each is wrong in the other's case.
  await page.getByRole("button", { name: "Rotate billing-service" }).click();
  await page.getByRole("button", { name: "Rotate key" }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toHaveText("Choose when the current key stops working.");
  expect(await viaGateway(request, secret, "/echo/ping")).toBe(200);
  await page.getByRole("radio", { name: "At once" }).check();
  await expect(page.getByLabel("Grace period", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Rotate key" }).click();
  await expect(page.getByText("The old key has stopped working.")).toBeVisible();
  const rotated = await takeSecret(page);
  expect(rotated).not.toBe(secret);

  expect(await viaGateway(request, secret, "/echo/ping")).toBe(401);
  expect(await viaGateway(request, rotated, "/echo/ping")).toBe(200);

  const active = page.locator('[data-testid="key-billing-service"][data-state="active"]');
  const revoked = page.locator('[data-testid="key-billing-service"][data-state="revoked"]');
  await expect(active).toHaveCount(1);
  await expect(revoked).toHaveCount(1);
  // Revoked keys offer no actions: the API would refuse them.
  await expect(revoked.getByRole("button")).toHaveCount(0);

  await active.getByRole("button", { name: "Revoke billing-service" }).click();
  await page.getByRole("button", { name: "Revoke key" }).click();
  await expect(revoked).toHaveCount(2);
  await expect(page.getByText('Key "billing-service" revoked')).toBeVisible();
  expect(await viaGateway(request, rotated, "/echo/ping")).toBe(401);

  await upstream.close();
});

test("rotation states the expiry it inherits, and an expired key cannot be rotated", async ({
  page,
  request,
}) => {
  await logIn(page, await signUp(request, "expiry"));
  await page.goto("/keys");

  await page.getByRole("button", { name: "Create your first key" }).click();
  await page.getByLabel("Name").fill("short-lived");
  await page.getByLabel("Expires after (days)").fill("30");
  await page.getByRole("dialog").getByRole("button", { name: "Create key" }).click();
  await page.getByRole("button", { name: "I have stored it" }).click();

  await page.getByRole("button", { name: "Create key" }).click();
  await page.getByLabel("Name").fill("long-lived");
  await page.getByRole("dialog").getByRole("button", { name: "Create key" }).click();
  await page.getByRole("button", { name: "I have stored it" }).click();

  // Formatted in the browser, whose locale is the one the dialog uses.
  const expiry = await page.evaluate(() =>
    new Date(Date.now() + 30 * 86_400_000).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    }),
  );
  await page.getByRole("button", { name: "Rotate short-lived" }).click();
  await expect(page.getByRole("dialog")).toContainText(`The new key keeps the same expiry: ${expiry}.`);
  await page.getByRole("button", { name: "Cancel" }).click();

  await page.getByRole("button", { name: "Rotate long-lived" }).click();
  await expect(page.getByRole("dialog")).toContainText("The new key does not expire");
  await page.getByRole("button", { name: "Cancel" }).click();

  // The API never creates a key in the past, so this one is aged in the database.
  await withDb(
    (sql) => sql`update api_keys set expires_at = now() - interval '1 day' where name = 'short-lived'`,
  );
  await page.reload();
  const expired = page.getByTestId("key-short-lived");
  await expect(expired).toHaveAttribute("data-state", "expired");
  await expect(expired.getByRole("button", { name: /Rotate/ })).toHaveCount(0);
  await expect(expired.getByRole("button", { name: /Revoke/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Rotate long-lived" })).toBeVisible();
});

test("with a grace period both keys work, until the old one is revoked", async ({ page, request }) => {
  const upstream = await startServer(() => ({ status: 200 }));
  await logIn(page, await signUp(request, "grace"));
  await createRoute(page, upstream.url);
  const old = await createKey(page, { name: "mobile-app" });
  await createKey(page, { name: "made-later" });
  await page.goto("/keys");

  await page.getByRole("button", { name: "Rotate mobile-app" }).click();
  await page.getByRole("radio", { name: "After a grace period" }).check();
  await page.getByLabel("Grace period", { exact: true }).selectOption("3 days");
  await page.getByRole("button", { name: "Rotate key" }).click();
  await expect(page.getByText("The old key works for another 3 days.")).toBeVisible();
  const secret = await takeSecret(page);

  // Proved through the gateway, and not only by what the page says.
  expect(await viaGateway(request, old.secret, "/echo/1")).toBe(200);
  expect(await viaGateway(request, secret, "/echo/2")).toBe(200);

  const replaced = rowOf(page, "mobile-app", "replaced");
  const active = rowOf(page, "mobile-app", "active");
  const { expiresAt } = (await listedKeys(page)).find((key) => key.id === old.id)!;
  expect(Math.abs(Date.parse(expiresAt!) - Date.now() - 3 * 86_400_000)).toBeLessThan(60_000);
  await expect(replaced).toContainText("Replaced");
  await expect(replaced).toContainText(`Works until ${await shownTime(page, expiresAt!)}`);
  // Both have the same name, so each says which key the other one is.
  await expect(replaced).toContainText(`Replaced by ${hintOf(secret)}`);
  await expect(active).toContainText(`Replaces ${hintOf(old.secret)}`);
  // They are neighbours, although another key was created in between.
  expect(await page.locator("tbody tr").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-state")))).toEqual([
    "active",
    "replaced",
    "active",
  ]);
  await expect(page.locator("tbody tr").nth(2)).toContainText("made-later");

  // The API refuses to replace it a second time, so that is not offered.
  await expect(replaced.getByRole("button", { name: /Rotate/ })).toHaveCount(0);
  const again = await page.request.post(`${GATEWAY_URL}/keys/${old.id}/rotate`);
  expect(again.status()).toBe(404);

  await replaced.getByRole("button", { name: "Revoke mobile-app" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(`replaced by ${hintOf(secret)} and stops by itself on`);
  await dialog.getByRole("button", { name: "Revoke key" }).click();
  await expect(page.getByText('Key "mobile-app" revoked')).toBeVisible();
  await expect(rowOf(page, "mobile-app", "revoked")).toContainText(`Replaced by ${hintOf(secret)}`);
  await expect(active).not.toContainText("Replaces");
  expect(await viaGateway(request, old.secret, "/echo/3")).toBe(401);
  expect(await viaGateway(request, secret, "/echo/4")).toBe(200);

  await upstream.close();
});

test("a grace period longer than the key has left is said to end with it", async ({ page, request }) => {
  await logIn(page, await signUp(request, "short-grace"));
  const old = await createKey(page, { name: "trial", expiresInDays: 2 });
  await page.goto("/keys");
  await page.getByRole("button", { name: "Rotate trial" }).click();
  await page.getByRole("radio", { name: "After a grace period" }).check();
  const warning = page.getByRole("dialog").getByRole("status");
  await expect(warning).toHaveCount(0); // 24 hours fit into the two days.
  await page.getByLabel("Grace period", { exact: true }).selectOption("7 days");
  const [{ expiresAt }] = await listedKeys(page);
  await expect(warning).toContainText(`This key expires before that, on ${await shownTime(page, expiresAt!)}.`);
  await expect(warning).toContainText("Both keys stop then");
  await page.getByRole("button", { name: "Rotate key" }).click();
  await expect(page.getByText(/^The old key works until .*, and this one expires then too\.$/)).toBeVisible();
  await takeSecret(page);

  const keys = await listedKeys(page);
  expect(keys.map((key) => key.expiresAt)).toEqual([expiresAt, expiresAt]);
  expect(keys.map((key) => key.id)).toContain(old.id);
});

test("a replaced key turns into an expired one while the page is open", async ({ page, request }) => {
  await logIn(page, await signUp(request, "grace-ends"));
  const { id } = await createKey(page, { name: "nightly" });
  await page.request.post(`${GATEWAY_URL}/keys/${id}/rotate`, { data: { gracePeriodMinutes: 60 } });
  await page.clock.install();
  await page.goto("/keys");
  await expect(rowOf(page, "nightly", "replaced")).toBeVisible();
  await page.clock.fastForward("01:01:00");
  await expect(rowOf(page, "nightly", "expired")).toBeVisible();
  await expect(rowOf(page, "nightly", "expired").getByRole("button")).toHaveCount(1);
});

test("shows when a key was last used, without claiming more than is known", async ({ page, request }) => {
  // The gateway writes this once a minute, and the page asks twice a minute.
  test.setTimeout(180_000);
  const upstream = await startServer(() => ({ status: 200 }));
  await logIn(page, await signUp(request, "last-used"));
  await createRoute(page, upstream.url);
  const used = await createKey(page, { name: "reporting" });
  await createKey(page, { name: "idle" });

  await page.goto("/keys");
  const row = page.getByTestId("key-reporting");
  await expect(row).toContainText("No use recorded");
  expect(await viaGateway(request, used.secret, "/echo/1")).toBe(200);
  await expect(row).toContainText("under 2 minutes ago", { timeout: 120_000 });
  await expect(page.getByTestId("key-idle")).toContainText("No use recorded");

  const { lastUsedAt } = (await listedKeys(page)).find((key) => key.id === used.id)!;
  const exact = await shownTime(page, lastUsedAt!);
  const time = row.locator("time").filter({ hasText: exact, visible: true });
  await expect(time).toHaveCount(0);
  const lastUsed = row.locator("td [tabindex='0']").filter({ visible: true });
  await lastUsed.focus();
  await expect(time).toBeVisible();
  await page.getByRole("heading", { level: 1 }).click();
  await expect(time).toHaveCount(0);
  await lastUsed.hover();
  await expect(time).toBeVisible();

  // Where it decides whether an action is safe.
  const note = page.getByTestId("last-used-note");
  await page.getByRole("button", { name: "Rotate reporting" }).click();
  await expect(note).toContainText(`Last used under 2 minutes ago, on ${exact}.`);
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Revoke idle" }).click();
  await expect(note).toContainText("No use recorded. A request in the last minute may be missing");
  await page.getByRole("button", { name: "Cancel" }).click();

  await withDb((sql) => sql`update api_keys set last_used_at = now() - interval '3 hours' where id = ${used.id}`);
  await page.reload();
  await expect(row).toContainText("3 hours ago");
  await page.getByRole("button", { name: "Revoke reporting" }).click();
  await expect(note).toContainText("Last used 3 hours ago");

  await upstream.close();
});

test("a key's own limit is set, changed and removed, and the gateway enforces it", async ({ page, request }) => {
  const upstream = await startServer(() => ({ status: 200 }));
  await logIn(page, await signUp(request, "key-limit"));
  await createRoute(page, upstream.url);
  const other = await createKey(page, { name: "unlimited" });
  const send = async (key: string, times: number) => {
    const statuses: number[] = [];
    for (let i = 0; i < times; i += 1) statuses.push(await viaGateway(request, key, "/echo/x"));
    return statuses;
  };

  await page.goto("/keys");
  await page.getByRole("button", { name: "Create key" }).click();
  const dialog = page.getByRole("dialog");
  await page.getByLabel("Name").fill("partner");
  const strategy = page.getByLabel("Rate limit for this key");
  await expect(strategy).toHaveValue("none");
  await expect(page.getByLabel("Capacity")).toHaveCount(0);

  await strategy.selectOption("Sliding window");
  await expect(dialog).toContainText("The workspace's limit now: Bursts of up to 100 requests, refilling at 20 per second.");
  await dialog.getByRole("button", { name: "Create key" }).click();
  await expect(page.getByText("Enter a value for Capacity.")).toBeVisible();
  await expect(page.getByText("Enter a value for Window.")).toBeVisible();
  await expect(page.getByLabel("Capacity")).toBeFocused();
  await page.getByLabel("Capacity").fill("2.5");
  await page.getByLabel("Window (seconds)").fill("90000");
  await dialog.getByRole("button", { name: "Create key" }).click();
  await expect(page.getByText("Capacity must be a whole number.")).toBeVisible();
  await expect(page.getByText("Window must be between 1 and 86,400.")).toBeVisible();
  await page.getByLabel("Capacity").fill("2");
  await page.getByLabel("Window (seconds)").fill("600");
  await expect(page.getByTestId("key-limit-summary")).toHaveText("At most 2 requests in any 600 second window.");
  await dialog.getByRole("button", { name: "Create key" }).click();
  const secret = await takeSecret(page);

  const row = page.getByTestId("key-partner");
  await expect(row).toContainText("2 in 600 s");
  await expect(page.getByTestId("key-unlimited")).toContainText("None");
  expect(await send(secret, 4)).toEqual([200, 200, 429, 429]);
  // It is the key's limit, and not the workspace's.
  expect(await send(other.secret, 4)).toEqual([200, 200, 200, 200]);

  await page.getByRole("button", { name: "Limit partner" }).click();
  await expect(strategy).toHaveValue("sliding_window");
  await expect(page.getByLabel("Capacity")).toHaveValue("2");
  await page.getByLabel("Capacity").fill("3");
  await page.getByRole("button", { name: "Save limit" }).click();
  await expect(page.getByText('Limit saved for "partner"')).toBeVisible();
  await expect(row).toContainText("3 in 600 s");
  expect(await send(secret, 3)).toEqual([200, 429, 429]);

  await page.getByRole("button", { name: "Limit partner" }).click();
  await strategy.selectOption("None");
  await expect(page.getByLabel("Capacity")).toHaveCount(0);
  await page.getByRole("button", { name: "Remove limit" }).click();
  await expect(page.getByText('Limit removed from "partner"')).toBeVisible();
  await expect(row).toContainText("None");
  expect(await send(secret, 4)).toEqual([200, 200, 200, 200]);

  // And one is given to a key that had none.
  await page.getByRole("button", { name: "Limit unlimited" }).click();
  await strategy.selectOption("Token bucket");
  await page.getByLabel("Capacity").fill("1");
  await page.getByLabel("Refill rate (per second)").fill("0.001");
  await page.getByRole("button", { name: "Save limit" }).click();
  await expect(page.getByTestId("key-unlimited")).toContainText("Bursts of 1, then 0.001/s");
  expect(await send(other.secret, 2)).toEqual([200, 429]);

  await upstream.close();
});

test("a viewer sees the state, last use and limit of every key, and no action", async ({ page, request, browser }) => {
  const admin = await browser.newPage();
  await logIn(admin, await signUp(request, "key-viewer"));
  const { id } = await createKey(admin, {
    name: "shared",
    rateLimit: { strategy: "leaky_bucket", capacity: 40, refillRate: 5, windowMs: 60_000 },
  });
  await admin.request.post(`${GATEWAY_URL}/keys/${id}/rotate`, { data: { gracePeriodMinutes: 60 } });
  await withDb((sql) => sql`update api_keys set last_used_at = now() - interval '5 minutes' where id = ${id}`);
  await logIn(page, await joinTeam(admin, request, "key-viewer", "viewer"));

  await page.goto("/keys");
  const replaced = rowOf(page, "shared", "replaced");
  await expect(replaced).toContainText("Works until");
  await expect(replaced).toContainText("5 minutes ago");
  await expect(replaced).toContainText("Holds 40, drains 5/s");
  await expect(rowOf(page, "shared", "active")).toContainText("Replaces");
  await expect(page.getByText("Read-only: an admin can change this")).toBeVisible();
  await expect(page.getByRole("group", { name: "API keys" }).getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("columnheader", { name: "Actions" })).toHaveCount(0);
  // Which is what the API says too.
  for (const refused of [
    await page.request.post(`${GATEWAY_URL}/keys/${id}/rotate`),
    await page.request.patch(`${GATEWAY_URL}/keys/${id}`, { data: { rateLimit: null } }),
    await page.request.delete(`${GATEWAY_URL}/keys/${id}`),
  ]) {
    expect(refused.status()).toBe(403);
  }
  await admin.close();
});

test.describe("when a request fails", () => {
  test.use({ expectedHttpErrors: [404, 500] });

  test("the dialog keeps what was chosen and says why, and the list stays", async ({ page, request }) => {
    await logIn(page, await signUp(request, "key-errors"));
    const { id } = await createKey(page, { name: "contested" });
    const tenantId = await tenantIdOf(page);
    await page.goto("/keys");

    // Someone else rotates the key while this dialog is open.
    await page.getByRole("button", { name: "Rotate contested" }).click();
    await page.getByRole("radio", { name: "After a grace period" }).check();
    const theirs = await page.request.post(`${GATEWAY_URL}/keys/${id}/rotate`, { data: { gracePeriodMinutes: 60 } });
    expect(theirs.status()).toBe(201);
    await page.getByRole("button", { name: "Rotate key" }).click();
    await expect(page.getByRole("dialog").getByRole("alert")).toContainText("This key was revoked or replaced in the meantime");
    await expect(page.getByTestId("one-time-secret")).toHaveCount(0);
    await expect(rowOf(page, "contested", "replaced")).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    const [{ count }] = await withDb(
      (sql) => sql`select count(*)::int from api_keys where tenant_id = ${tenantId}`,
    );
    expect(count).toBe(2);

    const fail = (route: import("@playwright/test").Route) =>
      route.fulfill({
        status: 500,
        headers: { "Access-Control-Allow-Origin": new URL(page.url()).origin, "Access-Control-Allow-Credentials": "true" },
        json: { error: "Internal Server Error", message: "The gateway had a problem" },
      });
    await page.route(`${GATEWAY_URL}/keys/*`, (route) =>
      route.request().method() === "PATCH" ? fail(route) : route.continue(),
    );
    await rowOf(page, "contested", "active").getByRole("button", { name: "Limit contested" }).click();
    await page.getByLabel("Rate limit for this key").selectOption("Leaky bucket");
    await page.getByLabel("Capacity").fill("7");
    await page.getByLabel("Drain rate (per second)").fill("1");
    await page.getByRole("button", { name: "Save limit" }).click();
    await expect(page.getByRole("dialog").getByRole("alert")).toHaveText("The gateway had a problem");
    await expect(page.getByLabel("Capacity")).toHaveValue("7");
    await page.unroute(`${GATEWAY_URL}/keys/*`);
    await page.getByRole("button", { name: "Save limit" }).click();
    await expect(rowOf(page, "contested", "active")).toContainText("Holds 7, drains 1/s");

    // A list that cannot be refreshed is still shown, and said to be old.
    await page.route(`${GATEWAY_URL}/keys`, fail);
    await page.waitForTimeout(5_100); // Until then the data counts as fresh.
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await expect(page.getByRole("main").getByRole("alert")).toContainText("Could not refresh this page");
    await expect(rowOf(page, "contested", "active")).toBeVisible();
  });
});
