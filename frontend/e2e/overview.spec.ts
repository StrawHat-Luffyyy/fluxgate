import type { Page } from "@playwright/test";
import { judgeHealth, judgeTraffic } from "../lib/health";
import type { Incident, Pulse } from "../lib/types";
import {
  expect,
  GATEWAY_URL,
  insertIncident,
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

const stat = (page: Page, label: string) => page.getByTestId(`stat-${label}`);

test("shows the values that known traffic should produce", async ({ page, request }) => {
  const upstream = await startServer((url) =>
    url.startsWith("/boom") ? { status: 500 } : { status: 200, delayMs: 100 },
  );
  await logIn(page, await signUp(request, "known"));
  const tenantId = await tenantIdOf(page);
  const created = await page.request.post(`${GATEWAY_URL}/keys`, { data: { name: "known-client" } });
  const key = (await created.json()).apiKey;
  await page.request.post(`${GATEWAY_URL}/admin/routes`, {
    data: { pathPrefix: "/shop", targetUrl: upstream.url },
  });
  await page.request.put(`${GATEWAY_URL}/admin/rate-limit`, {
    data: { strategy: "sliding_window", capacity: 12, refillRate: 1, windowMs: 3_600_000 },
  });

  // 15 requests: 9 succeed, 3 are answered 500 by the upstream, 3 are over the limit.
  const statuses: number[] = [];
  for (let i = 0; i < 9; i += 1) statuses.push(await viaGateway(request, key, "/shop/ok"));
  for (let i = 0; i < 3; i += 1) statuses.push(await viaGateway(request, key, "/shop/boom"));
  for (let i = 0; i < 3; i += 1) statuses.push(await viaGateway(request, key, "/shop/ok"));
  expect(statuses).toEqual([...Array(9).fill(200), 500, 500, 500, 429, 429, 429]);

  // Wait for the batch writer before the first read: the gateway caches analytics for 10s.
  await expect.poll(() => logCount(tenantId), { timeout: 15_000 }).toBe(15);

  await page.goto("/overview?range=1h");
  await expect(stat(page, "Requests")).toContainText("15");
  await expect(stat(page, "Requests")).toContainText("last hour");
  await expect(stat(page, "Failed")).toContainText("20.0%");
  await expect(stat(page, "Failed")).toContainText("3 answered 5xx");
  await expect(stat(page, "Rate limited")).toContainText("20.0%");
  await expect(stat(page, "Rate limited")).toContainText("3 turned away");
  // This workspace is minutes old, so there is no earlier hour to compare with.
  await expect(page.getByTestId("comparison-note")).toContainText("Nothing to compare with yet");
  await expect(stat(page, "Requests")).not.toContainText(/more|fewer|was/);

  // 9 of the 12 upstream calls took at least 100 ms, and a 429 must not count.
  const p95 = Number(/(\d+) ms/.exec((await stat(page, "p95 latency").innerText()) ?? "")?.[1]);
  expect(p95).toBeGreaterThanOrEqual(100);
  expect(p95).toBeLessThan(2000);

  const route = page.getByRole("group", { name: "Routes by failures" }).getByRole("row", { name: /\/shop/ });
  await expect(route.getByRole("cell").nth(1)).toHaveText(/^3/);
  await expect(route.getByRole("cell").nth(2)).toHaveText("3");
  await expect(route.getByRole("cell").nth(3)).toHaveText("15");
  const consumer = page.getByRole("group", { name: "Top consumers" }).getByRole("row", { name: /known-client/ });
  await expect(consumer.getByRole("cell").nth(1)).toHaveText("3");
  await expect(consumer.getByRole("cell").nth(2)).toHaveText("15");

  // The chart data adds up to the same totals, wherever the minute boundaries fell.
  await page.getByText("Chart data as a table").click();
  const bucketRows = page.getByRole("group", { name: "Traffic per time bucket" }).locator("tbody tr");
  const cells = await bucketRows.evaluateAll((rows) =>
    rows.map((row) => [...row.querySelectorAll("td")].map((td) => td.textContent ?? "")),
  );
  const sum = (column: number) => cells.reduce((total, row) => total + Number(row[column]), 0);
  expect(sum(1)).toBe(15);
  expect(sum(2)).toBe(3);
  expect(sum(4)).toBe(3);

  // The charts are drawn, and say what they measure.
  const flow = page.getByRole("figure", { name: /^Requests per minute: 15 in the last hour, 3 failed and 3 rate limited/ });
  await expect(flow.locator('[data-mark="failed"]').first()).toBeVisible();
  await expect(flow.locator('[data-mark="limited"]').first()).toBeVisible();
  await expect(flow.getByTestId("flow-readout")).toContainText(/Passed\s*9.*Limited\s*3.*Failed\s*3.*Incidents started\s*0/);
  await expect(page.getByRole("figure", { name: /^Latency percentiles/ })).toContainText(" ms");
  await expect(page.getByText("Gateway latency of upstream requests")).toBeVisible();

  await upstream.close();
});

test("switching range queries that range, by mouse and by keyboard", async ({ page, request }) => {
  await logIn(page, await signUp(request, "ranges"));
  const tenantId = await tenantIdOf(page);
  // One row inside each window, and one outside them all.
  await insertRequestLogs(tenantId, ["10 minutes", "3 hours", "2 days", "8 days"].map((age) => ({ age })));

  await page.goto("/overview");
  const requests = stat(page, "Requests");
  await expect(requests).toContainText("2");
  await expect(requests).toContainText("last 24 hours");

  await page.getByRole("radio", { name: "1h" }).click();
  await expect(page).toHaveURL(/range=1h/);
  await expect(requests).toContainText("last hour");
  await expect(requests).toContainText("1");

  // Arrow keys move along the group: 1h, 24h, 7d. Only the selected radio is a tab stop.
  await expect(page.getByRole("radio", { name: "1h" })).toHaveAttribute("tabindex", "0");
  await expect(page.getByRole("radio", { name: "7d" })).toHaveAttribute("tabindex", "-1");
  await page.getByRole("radio", { name: "1h" }).focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(page).toHaveURL(/range=7d/);
  await expect(page.getByRole("radio", { name: "7d" })).toBeFocused();
  await expect(requests).toContainText("last 7 days");
  await expect(requests).toContainText("3");

  // Every 7d tick has a date, since the hours repeat.
  await expect(page.getByRole("figure", { name: /^Requests per 6 hours/ })).toContainText(
    new Date().toLocaleString(undefined, { month: "short" }),
  );
});

test("each figure is compared with the period before, when the logs cover it", async ({ page, request }) => {
  await logIn(page, await signUp(request, "compare"));
  const tenantId = await tenantIdOf(page);
  await insertRequestLogs(tenantId, [
    ...Array.from({ length: 30 }, (_, i) => ({ age: `${20 + (i % 30)} minutes`, status: i < 3 ? 500 : 200, latencyMs: 80 })),
    ...Array.from({ length: 20 }, (_, i) => ({ age: `${70 + i} minutes`, status: i < 1 ? 500 : 200, latencyMs: 40 })),
    // Proves that the logs reach back past the start of the hour before.
    { age: "3 hours" },
  ]);
  await page.goto("/overview?range=1h");
  await expect(stat(page, "Requests")).toContainText("50.0% more");
  await expect(stat(page, "Failed")).toContainText("10.0%");
  await expect(stat(page, "Failed")).toContainText("was 5.00%");
  await expect(stat(page, "p95 latency")).toContainText("80 ms");
  await expect(stat(page, "p95 latency")).toContainText("was 40 ms");
  await expect(page.getByTestId("comparison-note")).toContainText("Compared with the hour before");

  await page.getByRole("radio", { name: "7d" }).click();
  await expect(page.getByTestId("comparison-note")).toContainText("logs are kept for 7 days");
});

test("the flow is read by keyboard, and its figures open the requests behind them", async ({ page, request }) => {
  await logIn(page, await signUp(request, "flow"));
  const tenantId = await tenantIdOf(page);
  await insertRequestLogs(tenantId, [
    { age: "3 hours", status: 503, route: "/late" },
    ...Array.from({ length: 5 }, () => ({ age: "3 hours", route: "/late" })),
    { age: "10 hours" },
  ]);
  // Two flagged requests, and one incident: the chart marks what broke, not each request.
  await postAlert(request, tenantId);
  await postAlert(request, tenantId);

  await page.goto("/overview");
  const flow = page.getByRole("figure", { name: /^Requests per hour/ });
  const readout = flow.getByTestId("flow-readout");
  await expect(readout).toContainText("The last 24 hours");
  await expect(readout).toContainText(/Incidents started\s*1/);
  await expect(flow.locator('[data-mark="marker"]')).toHaveCount(1);

  const slider = flow.getByRole("slider", { name: "Choose a time" });
  await slider.focus();
  await expect(slider).toHaveAttribute("aria-valuetext", /no time chosen/);
  await page.keyboard.press("End");
  await expect(slider).toHaveAttribute("aria-valuetext", /0 failed, 1 incidents started/);
  for (let i = 0; i < 3; i += 1) await page.keyboard.press("ArrowLeft");
  await expect(slider).toHaveAttribute("aria-valuetext", /5 passed, 0 limited, 1 failed, 0 incidents started/);
  await expect(readout).toContainText(/Failed\s*1/);

  await readout.getByRole("link", { name: /Failed/ }).click();
  await expect(page).toHaveURL(/\/requests\?from=.*&to=.*&status=5xx/);
  await expect(page.getByTestId("request-row")).toHaveCount(1);
  await expect(page.getByTestId("request-row")).toContainText("/late");
});

test("the times below the flow never overlap, and stay inside it", async ({ page, request }) => {
  await logIn(page, await signUp(request, "flowtimes"));
  await insertRequestLogs(await tenantIdOf(page), [{ age: "10 minutes" }, { age: "3 hours" }]);
  for (const range of ["1h", "24h", "7d"]) {
    await page.goto(`/overview?range=${range}`);
    const labels = page.getByRole("figure", { name: /^Requests per/ }).locator("[data-time-label]");
    for (const width of [320, 360, 768, 1024, 1280, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      const problems = () =>
        labels.evaluateAll((all) => {
          const chart = all[0].closest("svg")!.getBoundingClientRect();
          const boxes = all.map((label) => label.getBoundingClientRect());
          return boxes.flatMap(({ left, right }, i) => [
            ...(i > 0 && left < boxes[i - 1].right + 4 ? [`${all[i - 1].textContent} | ${all[i].textContent}`] : []),
            ...(left < chart.left || right > chart.right ? [`${all[i].textContent} is cut off`] : []),
          ]);
        });
      // One time alone gives no sense of scale.
      await expect(labels.nth(1)).toBeVisible();
      await expect.poll(problems, { message: `${range} at ${width} px` }).toEqual([]);
    }
  }
});

test.describe("the health statement", () => {
  const pulse = (recent: Partial<Pulse["recent"]>, lastRequestAt: string | null = new Date().toISOString()): Pulse => ({
    windowMinutes: 15,
    recent: { requests: 0, failed: 0, limited: 0, worstRoute: null, ...recent },
    lastRequestAt,
    hasProxied: true,
    openAnomalies: 0,
    activeIncidents: 0,
    incidents: [],
  });

  test("calls traffic healthy only with enough of it to know", () => {
    expect(judgeTraffic(pulse({}, null))).toMatchObject({ tone: "unknown", title: "No traffic yet" });
    expect(judgeTraffic(pulse({}))).toMatchObject({ tone: "unknown", title: "No traffic right now" });
    expect(judgeTraffic(pulse({ requests: 19 }))).toMatchObject({ tone: "unknown" });
    expect(judgeTraffic(pulse({ requests: 19, failed: 19 }))).toMatchObject({ tone: "unknown", look: "failed" });
    expect(judgeTraffic(pulse({ requests: 20 }))).toMatchObject({ tone: "ok" });
  });

  test("grades failures and rate limiting at the shares it states", () => {
    const worstRoute = { routePrefix: "/pay", failed: 1 };
    expect(judgeTraffic(pulse({ requests: 1000, failed: 9, worstRoute })).tone).toBe("ok");
    expect(judgeTraffic(pulse({ requests: 1000, failed: 10, worstRoute })).tone).toBe("warn");
    expect(judgeTraffic(pulse({ requests: 1000, failed: 49, worstRoute })).tone).toBe("warn");
    expect(judgeTraffic(pulse({ requests: 1000, failed: 50, worstRoute })).tone).toBe("bad");
    expect(judgeTraffic(pulse({ requests: 1000, limited: 99 })).tone).toBe("ok");
    expect(judgeTraffic(pulse({ requests: 1000, limited: 100 }))).toMatchObject({ tone: "warn", look: "limited" });
    expect(judgeTraffic(pulse({ requests: 100, failed: 6, worstRoute: { routePrefix: "/pay", failed: 6 } })).detail).toContain(
      "all on /pay",
    );
  });

  test("is never healthy while an incident is active", () => {
    const failing = (status: Incident["status"]) =>
      ({
        id: "1", signal: "error_rate", routePrefix: "/Orders", status, detector: "window",
        statistic: "share", baseline: 0.004, threshold: 0.02, observed: 0.3, peak: 0.4, eventCount: 0,
      }) as Incident;
    const healthy = pulse({ requests: 1000 });
    const busy = (incidents: Incident[], activeIncidents = incidents.length, traffic = healthy) =>
      judgeHealth({ ...traffic, incidents, activeIncidents });
    expect(judgeHealth(healthy)).toEqual(judgeTraffic(healthy));

    const title = "/Orders is failing far more than usual";
    expect(busy([failing("open")])).toMatchObject({ tone: "bad", title });
    // Someone is on it, but it is still not healthy.
    expect(busy([failing("acknowledged")])).toMatchObject({ tone: "warn", title });
    expect(busy([failing("open"), failing("acknowledged")])).toMatchObject({ tone: "bad", title: "2 incidents are active" });
    expect(busy([failing("acknowledged"), failing("acknowledged")])).toMatchObject({ tone: "warn" });
    // Only three are sent, so whether the others were acknowledged is not known.
    expect(busy([failing("acknowledged")], 4)).toMatchObject({ tone: "bad", title: "4 incidents are active" });
    expect(busy([failing("open")], 0).tone).toBe("bad");
    // Bad traffic stays bad, and an incident without traffic is still an incident.
    expect(busy([failing("acknowledged")], 1, pulse({ requests: 100, failed: 50 })).tone).toBe("bad");
    expect(busy([failing("open")], 1, pulse({}))).toMatchObject({ tone: "bad", title });
    // The figures of the traffic stay, as evidence.
    expect(busy([failing("open")]).detail).toBe(judgeTraffic(healthy).detail);
    // A gateway from before these fields.
    const older = { ...healthy, activeIncidents: undefined, incidents: undefined } as unknown as Pulse;
    expect(judgeHealth(older)).toEqual(judgeTraffic(healthy));
  });

  test("names the active incidents, links to each, and counts the rest", async ({ page, request }) => {
    await logIn(page, await signUp(request, "named"));
    const tenantId = await tenantIdOf(page);
    await insertRequestLogs(tenantId, Array.from({ length: 30 }, () => ({ age: "2 minutes" })));
    const incident = (route: string, started: string) =>
      insertIncident(tenantId, { signal: "error_rate", statistic: "share", numbers: [0, 0.02, 0.5, 0.5], route, started });
    await incident("/one", "40 minutes");
    await page.goto("/overview");
    const health = page.getByTestId("health");
    await expect(health).toHaveAttribute("data-tone", "bad");
    await expect(health.getByRole("heading")).toHaveText("/one is failing far more than usual");
    await expect(health).toContainText("30 requests in the last 15 minutes");
    await expect(health).not.toContainText("healthy");

    for (const route of ["/two", "/three", "/four", "/five"]) await incident(route, "10 minutes");
    await page.reload();
    await expect(health.getByRole("heading")).toHaveText("5 incidents are active");
    await expect(health.getByRole("listitem")).toHaveCount(3);
    await expect(health.getByRole("list", { name: "Active incidents" })).not.toContainText("/one");
    await health.getByRole("link", { name: "See 2 more incidents" }).click();
    await expect(page.getByTestId("incident-row")).toHaveCount(5);
  });

  test.describe("when it cannot be known", () => {
    test.use({ expectedHttpErrors: [500] });

    test("a failed load is not reported as health", async ({ page, request }) => {
      test.setTimeout(120_000);
      await logIn(page, await signUp(request, "unknown"));
      const tenantId = await tenantIdOf(page);
      await insertRequestLogs(tenantId, Array.from({ length: 30 }, () => ({ age: "2 minutes" })));
      const health = page.getByTestId("health");

      await page.route("**/requests/pulse", (route) => route.fulfill({ status: 500, body: "{}" }));
      await page.goto("/overview");
      await expect(health).toHaveAttribute("data-tone", "unknown", { timeout: 20_000 });
      await expect(health).toContainText("Health unknown");
      await expect(health).not.toContainText("healthy");
      // Still so while the next poll is failing, and not back to a loading state.
      await page.waitForRequest("**/requests/pulse", { timeout: 20_000 });
      await page.waitForRequest("**/requests/pulse");
      expect(await health.getAttribute("data-tone", { timeout: 100 })).toBe("unknown");

      await page.unroute("**/requests/pulse");
      await expect(health).toHaveAttribute("data-tone", "ok", { timeout: 20_000 });
      await expect(health).toContainText("Traffic is healthy");

      // Losing it later must not leave the old answer standing as the current one.
      await page.route("**/requests/pulse", (route) => route.fulfill({ status: 500, body: "{}" }));
      await expect(health).toHaveAttribute("data-tone", "unknown", { timeout: 30_000 });
      await expect(health).toContainText("it was: traffic is healthy");
    });
  });
});

test.describe("when a refresh fails", () => {
  test.use({ expectedHttpErrors: [500] });

  test("keeps the data on screen and says it is stale", async ({ page, request }) => {
    test.setTimeout(120_000);
    await logIn(page, await signUp(request, "stale"));
    const tenantId = await tenantIdOf(page);
    await insertRequestLogs(tenantId, [{ age: "10 minutes" }]);
    await postAlert(request, tenantId);

    const fail = (route: import("@playwright/test").Route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "INTERNAL_ERROR", message: "An unexpected error occurred" }),
      });
    const banner = page.getByRole("alert").filter({ hasText: "Could not refresh this page" });

    await page.goto("/overview");
    await expect(stat(page, "Requests")).toContainText("1");
    await expect(banner).toHaveCount(0);

    await page.route("**/analytics/overview*", fail);
    await expect(banner).toBeVisible({ timeout: 30_000 });
    await expect(banner).toContainText("Showing data from");
    await expect(stat(page, "Requests")).toContainText("1");

    await page.unroute("**/analytics/overview*");
    await expect(banner).toHaveCount(0, { timeout: 30_000 });

    await page.goto("/anomalies");
    await expect(page.getByTestId("incident-row")).toHaveCount(1);
    await page.route("**/incidents?*", fail);
    await expect(banner).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("incident-row")).toHaveCount(1);
  });

  test("the account area says so if /auth/me fails", async ({ page, request }) => {
    await logIn(page, await signUp(request, "mefail"));
    await page.route("**/auth/me", (route) => route.fulfill({ status: 500, body: "{}" }));
    await page.goto("/keys");
    await expect(page.getByText("Could not load your account")).toBeVisible({ timeout: 20_000 });

    await page.unroute("**/auth/me");
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByTestId("workspace-name")).toHaveText("E2E mefail");
  });
});
