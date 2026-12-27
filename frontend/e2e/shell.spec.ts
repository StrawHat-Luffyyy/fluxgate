import {
  expect,
  GATEWAY_URL,
  insertRequestLogs,
  joinTeam,
  logIn,
  postAlert,
  signUp,
  tenantIdOf,
  test,
} from "./support";

test("the command palette reaches pages, forms, routes and a single request by keyboard", async ({ page, request }) => {
  await logIn(page, await signUp(request, "palette"));
  const tenantId = await tenantIdOf(page);
  await page.request.post(`${GATEWAY_URL}/admin/routes`, {
    data: { pathPrefix: "/orders", targetUrl: "http://127.0.0.1:9/" },
  });
  const [id] = await insertRequestLogs(tenantId, [{ age: "1 minute", route: "/orders" }, { age: "1 minute", route: "/other" }]);
  await page.goto("/team");
  await expect(page.getByTestId("identity")).toContainText("Admin");

  const palette = page.getByRole("dialog", { name: "Command palette" });
  const input = palette.getByRole("combobox");
  await page.keyboard.press("Control+k");
  await expect(input).toBeFocused();
  await page.keyboard.type("webh");
  await expect(palette.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/webhooks$/);
  await expect(palette).toHaveCount(0);

  await page.keyboard.press("Control+k");
  await page.keyboard.type("orders");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/requests\?route=%2Forders/);
  await expect(page.getByTestId("request-row")).toHaveCount(1);

  await page.keyboard.press("Control+k");
  await page.keyboard.type(id);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("complementary", { name: "Request details" })).toContainText(id);

  // Arrow keys move the choice, and wrap.
  await page.keyboard.press("Control+k");
  const chosen = palette.getByRole("option", { selected: true });
  await expect(chosen).toContainText("Overview");
  await page.keyboard.press("ArrowUp");
  await expect(chosen).toContainText("Sign out");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(chosen).toContainText("Requests");
  await page.keyboard.type("zzzz");
  await expect(palette).toContainText("Nothing matches");
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);

  await page.getByRole("button", { name: "Find or go to" }).click();
  await page.keyboard.type("create api");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toContainText("Create API key");
  // Not over another dialog: this one could be showing a secret.
  await page.keyboard.press("Control+k");
  await expect(palette).toHaveCount(0);
  await expect(page.getByRole("dialog")).toContainText("Create API key");
});

test("the navigation counts active incidents, and the count follows triage", async ({ page, request }) => {
  await logIn(page, await signUp(request, "count"));
  const tenantId = await tenantIdOf(page);
  // With traffic, so that the page polls slowly and the count cannot follow by chance.
  await insertRequestLogs(tenantId, [{ age: "1 minute" }]);
  await page.goto("/anomalies");
  const link = page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: /Anomalies/ });
  await expect(link).toHaveAccessibleName("Anomalies");
  // Three flagged requests of one kind are one problem.
  for (let i = 0; i < 3; i += 1) await postAlert(request, tenantId);
  await postAlert(request, tenantId, { topFeature: "requestByteSize", topFeatureValue: 8_388_608 });
  await page.reload();
  await expect(link).toHaveAccessibleName(/2 active/);

  await page.getByTestId("incident-row").first().getByRole("link").click();
  await expect(link).toHaveAttribute("aria-current", "true");
  // Someone is working on it, and it is still going on.
  await page.getByRole("button", { name: "Acknowledge" }).click();
  await expect(page.getByRole("button", { name: "Acknowledge" })).toHaveCount(0);
  await expect(link).toHaveAccessibleName(/2 active/);
  await page.getByRole("button", { name: "Resolve" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Resolve" }).click();
  await expect(link).toHaveAccessibleName(/1 active/, { timeout: 5_000 });
});

test("activity shows admins who did what, and tells a viewer why it does not", async ({ page, request, browser }) => {
  const account = await signUp(request, "activity");
  await logIn(page, account);
  await page.request.post(`${GATEWAY_URL}/admin/routes`, {
    data: { pathPrefix: "/orders", targetUrl: "http://127.0.0.1:9/" },
  });
  await page.request.post(`${GATEWAY_URL}/keys`, { data: { name: "ci-runner" } });
  const viewer = await joinTeam(page, request, "reader", "viewer");

  await page.goto("/overview");
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Activity" }).click();
  const events = page.getByTestId("audit-event");
  await expect(events.first()).toContainText("Joined as a viewer");
  await expect(events.filter({ hasText: "Created the API key “ci-runner”" })).toContainText(account.email);
  await expect(events.filter({ hasText: "Created the route /orders" })).toHaveCount(1);
  await expect(events.filter({ hasText: `Invited ${viewer.email} as a viewer` })).toHaveCount(1);

  // No request is made that the API would refuse: the console guard fails on a 403.
  const reader = await browser.newPage();
  const refused: string[] = [];
  reader.on("response", (res) => res.status() === 403 && refused.push(res.url()));
  await logIn(reader, viewer);
  await reader.goto("/activity");
  await expect(reader.getByRole("heading", { name: "Only admins can see this" })).toBeVisible();
  await expect(reader.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Activity" })).toHaveCount(0);
  expect(refused).toEqual([]);
  await reader.close();
});

test("older activity loads on request", async ({ page, request }) => {
  await logIn(page, await signUp(request, "oldactivity"));
  for (let i = 0; i < 55; i += 1) {
    const res = await page.request.put(`${GATEWAY_URL}/admin/rate-limit`, {
      data: { strategy: "token_bucket", capacity: 100 + i, refillRate: 10, windowMs: 60_000 },
    });
    expect(res.status()).toBe(200);
  }
  await page.goto("/activity");
  await expect(page.getByTestId("audit-event")).toHaveCount(50);
  await page.getByRole("button", { name: "Load older activity" }).click();
  // 55 changes, and the sign-ins before them.
  await expect(page.getByTestId("audit-event").filter({ hasText: "Changed the rate limit" })).toHaveCount(55);
  await expect(page.getByTestId("audit-event").last()).toContainText("Signed in");
});

test("a page whose code arrives after the shell's still matches what the server sent", async ({ page, request }) => {
  await logIn(page, await signUp(request, "hydration"));
  // Text that only each page's own chunk has.
  const pages = {
    "/overview": "Checking traffic",
    "/requests": "Filter requests",
    "/routes": "Create your first route",
    "/keys": "Create your first key",
  };
  let marker = "";
  let delayed = 0;
  await page.route("**/_next/static/chunks/*.js", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    if (body.includes(marker)) {
      delayed += 1;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    await route.fulfill({ response, body });
  });
  for (const [path, text] of Object.entries(pages)) {
    marker = text;
    delayed = 0;
    await page.goto(path);
    await expect(page.getByTestId("identity")).toContainText("Admin");
    await page.waitForLoadState("networkidle");
    expect(delayed, path).toBeGreaterThan(0);
  }
  // A mismatch is a console error, which the guard on every test turns into a failure.
});

test("the server tells the browser where the gateway is", async ({ page, request }) => {
  await logIn(page, await signUp(request, "apiurl"));
  for (const path of ["/login", "/overview"]) {
    // What the server sent, before any script has run.
    expect(await (await page.request.get(path)).text(), path).toContain(`data-api-url="${GATEWAY_URL}"`);
    await page.goto(path);
    await page.waitForLoadState("networkidle");
    await expect(page.locator("html")).toHaveAttribute("data-api-url", GATEWAY_URL);
  }
});
