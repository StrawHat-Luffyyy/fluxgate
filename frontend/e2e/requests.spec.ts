import {
  expect,
  FOREST_MESSAGE,
  GATEWAY_URL,
  insertRequestLogs,
  logCount,
  logIn,
  postAlert,
  signUp,
  startServer,
  tenantIdOf,
  test,
  viaGateway,
} from "./support";

test("from the overview, a failing request is three clicks away", async ({ page, request }) => {
  const upstream = await startServer((path) => ({ status: path.startsWith("/boom") ? 503 : 200 }));
  await logIn(page, await signUp(request, "threeclicks"));
  const tenantId = await tenantIdOf(page);
  const key = (await (await page.request.post(`${GATEWAY_URL}/keys`, { data: { name: "checkout" } })).json()).apiKey;
  await page.request.post(`${GATEWAY_URL}/admin/routes`, {
    data: { pathPrefix: "/payments", targetUrl: upstream.url },
  });
  for (let i = 0; i < 24; i += 1) {
    await viaGateway(request, key, i % 6 === 0 ? "/payments/boom" : "/payments/ok");
  }
  await expect.poll(() => logCount(tenantId), { timeout: 15_000 }).toBe(24);

  await page.goto("/overview");
  let clicks = 0;
  const click = async (target: import("@playwright/test").Locator) => {
    clicks += 1;
    await target.click();
  };

  const health = page.getByTestId("health");
  await expect(health).toContainText("Requests are failing");
  await expect(health).toContainText("all on /payments");
  await click(health.getByRole("link", { name: "See failed requests" }));

  const rows = page.getByTestId("request-row");
  await expect(rows).toHaveCount(4);
  await expect(page.getByLabel("Status", { exact: true })).toHaveValue("5xx");
  await click(rows.first().getByRole("link"));

  const detail = page.getByRole("complementary", { name: "Request details" });
  await expect(detail).toContainText("503 Failed");
  await expect(detail).toContainText("Your service answered with an error.");
  await expect(detail).toContainText("checkout");
  expect(clicks).toBeLessThanOrEqual(3);

  await upstream.close();
});

test("filters live in the URL, so a view can be shared and restored", async ({ page, request, browser }) => {
  const account = await signUp(request, "filters");
  await logIn(page, account);
  const tenantId = await tenantIdOf(page);
  const key = (await (await page.request.post(`${GATEWAY_URL}/keys`, { data: { name: "mobile" } })).json()).key.id;
  await insertRequestLogs(tenantId, [
    { age: "1 minute", route: "/a", latencyMs: 900, apiKeyId: key },
    { age: "2 minutes", route: "/a", latencyMs: 20, apiKeyId: key },
    { age: "3 minutes", route: "/a", latencyMs: 800 },
    { age: "4 minutes", route: "/b", status: 502, latencyMs: 700 },
    { age: "5 minutes", route: "/b", limited: true, latencyMs: 1 },
    { age: "2 days", route: "/a", latencyMs: 950, apiKeyId: key },
  ]);

  await page.goto("/requests");
  const rows = page.getByTestId("request-row");
  await expect(rows).toHaveCount(5);

  await page.getByLabel("Status", { exact: true }).selectOption("limited");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("429 Limited");
  await expect(page).toHaveURL(/status=limited/);
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(rows).toHaveCount(5);
  await expect(page).toHaveURL(/\/requests$/);

  await page.getByLabel("API key", { exact: true }).selectOption({ label: await page.getByLabel("API key", { exact: true }).locator("option").nth(1).innerText() });
  await expect(rows).toHaveCount(2);
  await page.getByLabel("Minimum latency in milliseconds").fill("500");
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(1);
  await page.getByRole("radio", { name: "7d" }).click();
  await expect(rows).toHaveCount(2);
  await rows.nth(1).getByRole("link").click();
  await expect(page.getByRole("complementary", { name: "Request details" })).toContainText("950 ms");

  // Someone else in the workspace opens the same address and sees the same thing.
  const other = await browser.newPage();
  await logIn(other, account);
  await other.goto(page.url());
  await expect(other.getByTestId("request-row")).toHaveCount(2);
  await expect(other.getByLabel("Minimum latency in milliseconds")).toHaveValue("500");
  await expect(other.getByRole("radio", { name: "7d" })).toBeChecked();
  await expect(other.getByRole("complementary", { name: "Request details" })).toContainText("950 ms");
  await other.close();

  // A link that was cut short or edited falls back instead of failing.
  await page.goto("/requests?status=nonsense&key=abc&min=-4&from=yesterday&id=zzz");
  await expect(rows).toHaveCount(5);
});

test("the details close with Back or Esc, and focus goes to them and returns", async ({ page, request }) => {
  await logIn(page, await signUp(request, "details"));
  const tenantId = await tenantIdOf(page);
  const [requestId] = await insertRequestLogs(tenantId, [
    { age: "1 minute", status: 504, latencyMs: 30_000 },
    { age: "2 minutes", status: 404, proxied: false, route: "/typo" },
  ]);
  await postAlert(request, tenantId, { requestId });

  await page.goto("/requests");
  const first = page.getByTestId("request-row").first().getByRole("link");
  const detail = page.getByRole("complementary", { name: "Request details" });
  await first.focus();
  await page.keyboard.press("Enter");
  await expect(detail).toContainText("Your service did not answer in time, or it answered 504 itself.");
  await expect(detail).toContainText(FOREST_MESSAGE);
  await expect(detail.getByRole("heading", { name: "Request details" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(detail).toHaveCount(0);
  await expect(first).toBeFocused();

  await page.getByTestId("request-row").nth(1).getByRole("link").click();
  await expect(detail).toContainText("No route matched /typo");
  await page.goBack();
  await expect(detail).toHaveCount(0);
  await expect(page.getByTestId("request-row")).toHaveCount(2);

  // On a phone there is no room beside the list, so the same details open over it.
  await page.setViewportSize({ width: 360, height: 740 });
  await first.click();
  const drawer = page.getByRole("dialog", { name: "Request details" });
  await expect(drawer).toContainText("504 Failed");
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(first).toBeFocused();
});

test("older requests load in order, with none missing or repeated", async ({ page, request }) => {
  await logIn(page, await signUp(request, "paging"));
  const tenantId = await tenantIdOf(page);
  await insertRequestLogs(
    tenantId,
    Array.from({ length: 70 }, (_, i) => ({ age: `${i + 1} minutes`, latencyMs: i + 1 })),
  );
  await page.goto("/requests");
  const rows = page.getByTestId("request-row");
  await expect(rows).toHaveCount(50);
  // Arrives between the two pages, and belongs on neither.
  await insertRequestLogs(tenantId, [{ age: "1 second", latencyMs: 9_999 }]);
  await page.getByRole("button", { name: "Load older requests" }).click();
  await expect(rows).toHaveCount(70);
  const latencies = await rows.evaluateAll((all) => all.map((row) => parseInt(row.querySelectorAll("td")[2].innerText, 10)));
  expect(latencies).toEqual(Array.from({ length: 70 }, (_, i) => i + 1));
  await expect(page.getByRole("button", { name: "Load older requests" })).toHaveCount(0);

  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(rows.first()).toContainText("10.00 s");
});

test("empty results say why, and what to do", async ({ page, request }) => {
  await logIn(page, await signUp(request, "emptyrequests"));
  await page.goto("/requests");
  await expect(page.getByRole("heading", { name: "No requests in the last 24 hours" })).toBeVisible();

  await insertRequestLogs(await tenantIdOf(page), [{ age: "3 days" }]);
  await page.getByRole("button", { name: "Show 7 days" }).click();
  await expect(page.getByTestId("request-row")).toHaveCount(1);
  await page.getByLabel("Status", { exact: true }).selectOption("5xx");
  await expect(page.getByRole("heading", { name: "No requests match" })).toBeVisible();
  await page.getByRole("button", { name: /Clear filters and show/ }).click();
  await expect(page.getByTestId("request-row")).toHaveCount(1);
});

test.describe("when something is not there", () => {
  test.use({ expectedHttpErrors: [404, 503] });

  test("a request past retention, and a search that fails, each say so", async ({ page, request }) => {
    await logIn(page, await signUp(request, "gone"));
    await insertRequestLogs(await tenantIdOf(page), [{ age: "1 minute" }]);
    await page.goto("/requests?id=00000000-0000-4000-8000-00000000dead");
    await expect(page.getByRole("heading", { name: "This request is not in the log" })).toBeVisible();

    await page.route("**/requests?*from=*", (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "REQUESTS_TIMEOUT", message: "This search took too long. Choose a shorter time range." }),
      }),
    );
    await page.goto("/requests?range=7d");
    await expect(page.getByRole("alert").filter({ hasText: "Choose a shorter time range" })).toBeVisible({ timeout: 20_000 });
    await page.unroute("**/requests?*from=*");
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByTestId("request-row")).toHaveCount(1);
  });
});
