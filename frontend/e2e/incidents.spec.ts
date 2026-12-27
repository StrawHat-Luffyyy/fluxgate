import type { Page } from "@playwright/test";
import {
  affectedInExplorer,
  describeEnding,
  describeIncident,
  formatStatistic,
  incidentFigures,
  incidentPeriod,
  KNOWN_SIGNALS,
  nextSteps,
  readIncidentFilters,
  writeIncidentFilters,
} from "../lib/incidents";
import type { Incident, IncidentDetail } from "../lib/types";
import {
  expect,
  FOREST_MESSAGE,
  GATEWAY_URL,
  insertIncident,
  insertRequestLogs,
  joinTeam,
  logIn,
  postAlert,
  signUp,
  tenantIdOf,
  test,
  withDb,
  type IncidentRow,
} from "./support";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

test.describe("the wording", () => {
  const START = "2026-03-02T10:00:00.000Z";
  const incident = (change: Partial<Incident>): Incident => ({
    id: "1",
    signal: "error_rate",
    routePrefix: "/orders",
    status: "open",
    detector: "window",
    summary: "What the detector said",
    statistic: "share",
    baseline: 0.004,
    threshold: 0.02,
    observed: 0.312,
    peak: 0.45,
    eventCount: 0,
    startedAt: START,
    lastSeenAt: "2026-03-02T10:18:00.000Z",
    endedAt: null,
    resolution: null,
    acknowledgedAt: null,
    acknowledgedBy: null,
    resolvedAt: null,
    resolvedBy: null,
    createdAt: START,
    ...change,
  });
  const ended = { status: "resolved", resolution: "recovered", endedAt: "2026-03-02T10:18:00.000Z" } as const;
  const said = (change: Partial<Incident>) => {
    const { title, detail } = describeIncident(incident(change));
    return `${title}. ${detail}`;
  };

  test("gives every statistic its unit", () => {
    expect(formatStatistic("share", 0.312)).toBe("31.2%");
    expect(formatStatistic("p50", 1234)).toBe("1.23 s");
    expect(formatStatistic("p90", 87.4)).toBe("87 ms");
    expect(formatStatistic("requests_per_minute", 412.7)).toBe("413 requests a minute");
    expect(formatStatistic("requests_per_minute", 1)).toBe("1 request a minute");
    expect(formatStatistic("requests_per_minute", 0.44)).toBe("0.4 requests a minute");
    expect(formatStatistic("latencyMs", 4200)).toBe("4.20 s");
    expect(formatStatistic("requestByteSize", 8_388_608)).toBe("8.0 MB");
    expect(formatStatistic("responseByteSize", 512)).toBe("512 B");
    // No unit is known, so the number does not stand alone, or pass for something else.
    expect(formatStatistic("queue_depth", 12)).toBe("12 (queue_depth)");
    expect(formatStatistic("constructor", 12)).toBe("12 (constructor)");
  });

  test("says what each signal means, while it is going on and once it is over", () => {
    expect(said({})).toBe(
      "/orders is failing far more than usual. 31.2% of requests failed at the last check, and 45.0% at the peak. 0.40% is usual.",
    );
    expect(said(ended)).toBe("/orders failed far more than usual. 45.0% of requests failed at the peak. 0.40% is usual.");
    // One number is not given twice.
    expect(said({ observed: 0.45 })).toBe(
      "/orders is failing far more than usual. 45.0% of requests failed at the last check, the most so far. 0.40% is usual.",
    );
    expect(said({ signal: "auth_failures", baseline: 0 })).toBe(
      "/orders is refusing far more requests than usual. 31.2% of requests were answered 401 or 403 at the last check, and 45.0% at the peak. 0% is usual.",
    );
    const slow = { signal: "latency", statistic: "p50", baseline: 40, observed: 900, peak: 1200 };
    expect(said(slow)).toBe(
      "/orders is much slower than usual. Median latency was 900 ms at the last check, and 1.20 s at the peak. 40 ms is usual.",
    );
    expect(said({ ...slow, ...ended, statistic: "p90" })).toBe(
      "/orders was much slower than usual. 90th percentile latency was 1.20 s at the peak. 40 ms is usual.",
    );
    const busy = { signal: "volume", statistic: "requests_per_minute", baseline: 12, observed: 300, peak: 410 };
    expect(said(busy)).toBe(
      "/orders is getting far more requests than usual. It got 300 requests a minute at the last check, and 410 requests a minute at the peak. 12 requests a minute is usual.",
    );
    expect(said({ ...busy, ...ended })).toContain("/orders got far more requests than usual.");
  });

  test("says of single requests that they were flagged, and not what is usual", () => {
    const flagged = { detector: "range_guard", signal: "payload", statistic: "requestByteSize" };
    const sizes = { baseline: 2048, threshold: 1_048_576, observed: 4_194_304, peak: 8_388_608 };
    expect(said({ ...flagged, ...sizes, eventCount: 1 })).toBe(
      "/orders received a request far larger than usual. It was 8.0 MB. The largest in the hour before was 2.0 KB.",
    );
    expect(said({ ...flagged, ...sizes, eventCount: 3 })).toBe(
      "/orders received requests far larger than usual. 3 requests were flagged, the largest at 8.0 MB. The largest in the hour before was 2.0 KB.",
    );
    expect(said({ ...flagged, ...sizes, statistic: "responseByteSize", eventCount: 1 })).toContain("sent a response far larger");
    // From an older consumer: no route, and nothing to compare with.
    expect(
      said({ detector: "forest", signal: "latency", statistic: "latencyMs", routePrefix: null, baseline: null, threshold: null, observed: 4200, peak: 4200, eventCount: 1 }),
    ).toBe("One route had a request that took far longer than usual. It was 4.20 s.");
  });

  test("still makes sense of names it has never seen", () => {
    const unknown = { signal: "cache_misses", statistic: "misses", summary: "/orders missed the cache 90 times" };
    expect(said(unknown)).toBe("/orders has unusual cache misses. /orders missed the cache 90 times");
    expect(said({ ...unknown, ...ended })).toContain("/orders had unusual cache misses.");
    expect(said({ signal: "toString" })).toContain("has unusual toString");
    expect(describeEnding(incident({ ...ended, resolution: "rolled_back" }))).toEqual({
      label: "Rolled back",
      detail: "It ended with “rolled back”.",
      recovered: false,
    });
    expect(nextSteps("cache_misses")).toHaveLength(1);
    for (const signal of KNOWN_SIGNALS) expect(nextSteps(signal).length, signal).toBeGreaterThan(1);
  });

  test("only a recovery says that the problem went away", () => {
    const ending = (resolution: string, change: Partial<Incident> = {}) =>
      describeEnding(incident({ ...ended, resolution, ...change }));
    expect(ending("recovered")).toMatchObject({ label: "Recovered", recovered: true });
    expect(ending("no_traffic").detail).toContain("does not mean it was fixed");
    expect(ending("new_baseline").detail).toContain("It did not go back");
    expect(ending("quiet").detail).toContain("Whether it recovered is not known");
    expect(ending("quiet", { detector: "forest" }).detail).toContain("No more requests like this");
    expect(ending("manual", { resolvedBy: "ada@example.com" }).detail).toBe("ada@example.com marked it as resolved.");
    for (const other of ["no_traffic", "new_baseline", "quiet", "manual"]) {
      expect(ending(other).recovered, other).toBe(false);
    }
  });

  test("gives the period, and the numbers that are drawn", () => {
    expect(incidentPeriod(incident({}))).toMatch(/^Since .+ \(.+\)$/);
    expect(incidentPeriod(incident({ detector: "forest", eventCount: 2 }))).toMatch(/^Since /);
    expect(incidentPeriod(incident({ detector: "forest", eventCount: 1 }))).toMatch(/^At .+ \(.+\)$/);
    expect(incidentPeriod(incident(ended))).toMatch(/^From .+ until .+ \(18 minutes\)$/);
    expect(incidentPeriod(incident({ ...ended, endedAt: START }))).toMatch(/^At /);
    expect(incidentPeriod(incident({ ...ended, endedAt: "2026-03-02T12:30:00.000Z" }))).toContain("(2 h 30 min)");

    const drawn = (change: Partial<Incident>) => {
      const { figures, threshold } = incidentFigures(incident(change));
      return [...figures.map(({ label, text }) => `${label}: ${text}`), threshold?.text];
    };
    expect(drawn({})).toEqual(["Usual: 0.40%", "At the last check: 31.2%", "At the peak: 45.0%", "2.00%"]);
    // Whoever resolves it, the last value is from the last check and not from the end.
    expect(drawn({ ...ended, resolution: "manual" })).toContain("At the last check: 31.2%");
    expect(
      drawn({ detector: "forest", statistic: "latencyMs", baseline: null, threshold: null, observed: 4200, peak: 5000, eventCount: 2 }),
    ).toEqual(["First flagged: 4.20 s", "Slowest flagged: 5.00 s", undefined]);
  });

  test("links to the requests only where the log still has them", () => {
    const now = Date.parse("2026-03-20T12:00:00.000Z");
    const NONE = { statusCodes: null, minStatusCode: null, minLatencyMs: null, minBytes: null };
    const affected = (from: number, to: number | null, filter: Partial<IncidentDetail["affectedRequests"]>, change = {}) => {
      const { logs, links } = affectedInExplorer(
        {
          ...incident(change),
          requestIds: [],
          affectedRequests: {
            routePrefix: "/orders",
            from: new Date(now - from).toISOString(),
            to: to === null ? null : new Date(now - to).toISOString(),
            ...NONE,
            ...filter,
          },
        },
        now,
      );
      return { logs, links: links.map(({ href }) => Object.fromEntries(new URL(href, "http://x").searchParams)) };
    };
    // A minute early, because the log has when a request arrived and not when it was answered.
    expect(affected(10 * MINUTE, null, { minStatusCode: 500 })).toEqual({
      logs: "kept",
      links: [{ from: "2026-03-20T11:49:00.000Z", status: "5xx", route: "/orders" }],
    });
    // One instant is a range that the log would refuse.
    expect(affected(10 * MINUTE, 10 * MINUTE, { minLatencyMs: 812.4 }).links).toEqual([
      { from: "2026-03-20T11:49:00.000Z", to: "2026-03-20T11:50:01.000Z", route: "/orders", min: "813" },
    ]);
    expect(affected(DAY, null, { statusCodes: [401, 403] }).links.map(({ status }) => status)).toEqual(["401", "403"]);
    expect(affected(8 * DAY, 6 * DAY, { minStatusCode: 500 })).toMatchObject({
      logs: "partial",
      links: [{ from: "2026-03-13T12:00:00.000Z" }],
    });
    expect(affected(9 * DAY, 8 * DAY, { minStatusCode: 500 })).toEqual({ logs: "gone", links: [] });
    expect(affected(DAY, DAY, {}, { threshold: null })).toEqual({ logs: "kept", links: [] });
  });

  test("filters survive being written to an address, and a damaged address is not an error", () => {
    const filters = { status: "resolved", signal: "error_rate", route: "/a b&c" } as const;
    expect(readIncidentFilters(writeIncidentFilters(filters))).toEqual(filters);
    const none = { status: undefined, signal: undefined, route: undefined };
    expect(readIncidentFilters(new URLSearchParams("status=nope&signal=&route=%00"))).toEqual(none);
  });
});

const rows = (page: Page) => page.getByTestId("incident-row");
const section = (page: Page, name: "Active" | "Resolved") =>
  page.locator("section").filter({ has: page.getByRole("heading", { name, exact: true }) });

const FAILING: IncidentRow = { signal: "error_rate", statistic: "share", numbers: [0.004, 0.02, 0.312, 0.45] };

/** One of each signal, with a request in the log that each affected and one that it did not. */
const SIGNALS: { row: IncidentRow; title: string; numbers: string[]; log: Parameters<typeof insertRequestLogs>[1]; opens?: RegExp }[] = [
  {
    row: FAILING,
    title: "/orders is failing far more than usual",
    numbers: ["0.40%", "31.2%", "45.0%", "2.00%"],
    log: [{ age: "5 minutes", status: 503 }, { age: "5 minutes" }],
    opens: /status=5xx/,
  },
  {
    row: { signal: "auth_failures", statistic: "share", numbers: [0, 0.05, 0.6, 0.7] },
    title: "/orders is refusing far more requests than usual",
    numbers: ["0%", "60.0%", "70.0%", "5.00%"],
    log: [{ age: "5 minutes", status: 401 }, { age: "5 minutes", status: 404 }],
    opens: /status=401/,
  },
  {
    row: { signal: "latency", statistic: "p90", numbers: [40, 120.5, 900, 1200] },
    title: "/orders is much slower than usual",
    numbers: ["40 ms", "900 ms", "1.20 s", "121 ms"],
    log: [{ age: "5 minutes", latencyMs: 950 }, { age: "5 minutes", latencyMs: 40 }],
    opens: /min=121/,
  },
  {
    row: { signal: "volume", statistic: "requests_per_minute", numbers: [12, 60, 300, 410] },
    title: "/orders is getting far more requests than usual",
    numbers: ["12 requests a minute", "300 requests a minute", "410 requests a minute", "60 requests a minute"],
    log: [{ age: "5 minutes" }, { age: "5 minutes", route: "/other" }],
    opens: /route=%2Forders/,
  },
  {
    row: {
      signal: "payload",
      statistic: "requestByteSize",
      numbers: [2048, 1_048_576, 8_388_608, 8_388_608],
      detector: "range_guard",
      eventCount: 1,
    },
    title: "/orders received a request far larger than usual",
    numbers: ["2.0 KB", "8.0 MB", "1.0 MB"],
    log: [{ age: "5 minutes", requestBytes: 8_388_608 }, { age: "5 minutes", requestBytes: 100 }],
    opens: /route=%2Forders/,
  },
  {
    row: { signal: "cache_misses", statistic: "misses", numbers: [3, 10, 90, 95], summary: "/orders missed the cache 90 times" },
    title: "/orders has unusual cache misses",
    numbers: ["3 (misses)", "90 (misses)", "95 (misses)", "10 (misses)"],
    log: [{ age: "5 minutes" }, { age: "5 minutes", route: "/other" }],
  },
];

test("every signal, known or not, says what broke, how far from usual, and which requests", async ({ page, request }) => {
  test.setTimeout(120_000);
  await logIn(page, await signUp(request, "signals"));
  const tenantId = await tenantIdOf(page);
  for (const { row, title, numbers, log, opens } of SIGNALS) {
    await test.step(row.signal, async () => {
      await withDb(async (sql) => {
        await sql`delete from incidents where tenant_id = ${tenantId}`;
        await sql`delete from request_logs where tenant_id = ${tenantId}`;
      });
      await insertRequestLogs(tenantId, log.map((entry) => ({ route: "/orders", ...entry })));
      await insertIncident(tenantId, row);

      await page.goto("/anomalies");
      await expect(section(page, "Active").getByTestId("incident-row")).toHaveCount(1);
      await page.getByRole("link", { name: title }).click();
      await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
      await expect(page.getByRole("main")).toContainText(/(Since|At) .+20 minutes ago/);

      const figures = page.getByTestId("incident-figures");
      for (const number of numbers) await expect(figures).toContainText(number);
      await expect(page.getByTestId("affected-request")).toHaveCount(1);
      await expect(page.getByRole("heading", { name: "What to look at next" })).toBeVisible();

      if (opens) {
        await page.getByRole("link", { name: /^Open (the|requests|all)/ }).first().click();
        await expect(page).toHaveURL(opens);
        // The request log cannot filter by size, and its link says that it opens all of them.
        await expect(page.getByTestId("request-row")).toHaveCount(row.signal === "payload" ? 2 : 1);
      }
    });
  }
});

test("each way of ending is told apart, on a timeline by day", async ({ page, request }) => {
  await logIn(page, await signUp(request, "endings"));
  const tenantId = await tenantIdOf(page);
  const end = (resolution: string, day: number, more: Partial<IncidentRow> = {}) =>
    insertIncident(tenantId, { ...FAILING, route: `/${resolution}`, started: `${day} days 20 minutes`, ended: `${day} days`, resolution, ...more });
  await end("recovered", 1);
  await end("no_traffic", 1);
  await end("new_baseline", 2);
  await end("quiet", 3);
  await end("manual", 4, { resolvedBy: "ada@example.com" });
  await end("rolled_back", 5);

  await page.goto("/anomalies");
  await expect(section(page, "Active")).toContainText("No incident is active.");
  await expect(rows(page)).toHaveCount(6);
  await expect(section(page, "Resolved").getByRole("heading", { level: 3 })).toHaveCount(5);
  await expect(rows(page).first()).toContainText("20 minutes");
  // Only what recovered looks like good news.
  await expect(rows(page).filter({ hasText: "Recovered" })).toHaveCount(1);

  for (const [route, label, words] of [
    ["recovered", "Recovered", "back to usual for 10 minutes"],
    ["no_traffic", "Traffic stopped", "does not mean it was fixed"],
    ["new_baseline", "Now counts as usual", "It did not go back"],
    ["quiet", "Nothing more reported", "Whether it recovered is not known"],
    ["manual", "Resolved by an admin", "ada@example.com marked it as resolved"],
    ["rolled_back", "Rolled back", "It ended with “rolled back”"],
  ]) {
    await expect(rows(page).filter({ hasText: `/${route} ` })).toContainText(label);
    await page.getByRole("link", { name: `/${route} failed far more than usual` }).click();
    await expect(page.getByRole("definition").filter({ hasText: words })).toBeVisible();
    await expect(page.getByRole("button", { name: /Acknowledge|Resolve/ })).toHaveCount(0);
    await page.goBack();
  }
});

test("from the overview, the affected requests are at most three clicks away", async ({ page, request }) => {
  await logIn(page, await signUp(request, "clicks"));
  const tenantId = await tenantIdOf(page);
  await insertRequestLogs(tenantId, [
    ...Array.from({ length: 40 }, () => ({ age: "5 minutes", route: "/orders" })),
    { age: "4 minutes", route: "/orders", status: 503 },
  ]);
  // The way it really arrives: signed, from the detection service.
  const now = Date.now();
  const at = (minutes: number) => new Date(now - minutes * MINUTE).toISOString();
  await postAlert(request, tenantId, {
    detector: "window", signal: "error_rate", routePrefix: "/orders", baseline: 0.004, threshold: 0.02,
    topFeature: "statusCode", topFeatureValue: 0.312, attribution: {}, features: {},
    window: { state: "firing", startedAt: at(10), windowEnd: at(1), endedAt: at(1), observed: 0.312, peak: 0.45, statistic: "share", requestIds: [] },
  });

  await page.goto("/overview");
  await page.getByTestId("health").getByRole("link", { name: "See what is affected" }).click();
  await expect(page.getByTestId("affected-request")).toHaveCount(1);
  await page.getByRole("link", { name: "Open the failed requests" }).click();
  await expect(page.getByTestId("request-row")).toHaveCount(1);
  await page.getByTestId("request-row").getByRole("link").click();
  await expect(page.getByRole("heading", { name: "Related requests" })).toBeVisible();
});

test("a workspace without incidents says so, and what would appear", async ({ page, request }) => {
  await logIn(page, await signUp(request, "calm"));
  await page.goto("/anomalies");
  await expect(page.getByText("No incidents so far")).toBeVisible();
  await expect(page.getByTestId("before-incidents")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Anomalies", exact: true })).toBeVisible();
});

test("filters are in the address, so a view can be shared", async ({ page, request, browser }) => {
  const account = await signUp(request, "shared");
  await logIn(page, account);
  const tenantId = await tenantIdOf(page);
  const ended = { started: "2 hours", ended: "1 hour" };
  await insertIncident(tenantId, FAILING);
  await insertIncident(tenantId, { ...FAILING, route: "/users", acknowledgedBy: "ada@example.com" });
  await insertIncident(tenantId, { ...FAILING, ...ended });
  await insertIncident(tenantId, { ...SIGNALS[2].row, ...ended });
  await insertIncident(tenantId, { ...SIGNALS[5].row, ...ended, route: "/gone" });

  await page.goto("/anomalies");
  await expect(rows(page)).toHaveCount(5);
  await page.getByLabel("Signal").selectOption({ label: "Failures" });
  await expect(rows(page)).toHaveCount(3);
  await page.getByLabel("Route").selectOption("/orders");
  await expect(rows(page)).toHaveCount(2);
  await page.getByLabel("Status").selectOption("resolved");
  await expect(rows(page)).toHaveCount(1);
  await expect(section(page, "Active")).toHaveCount(0);
  await expect(page).toHaveURL(/\/anomalies\?status=resolved&signal=error_rate&route=%2Forders$/);

  const colleague = await browser.newPage();
  await logIn(colleague, account);
  await colleague.goto(page.url());
  await expect(rows(colleague)).toHaveCount(1);
  await expect(colleague.getByLabel("Status")).toHaveValue("resolved");
  await expect(colleague.getByLabel("Route")).toHaveValue("/orders");
  // What this page has no list of is still shown as chosen, and not as "any".
  await colleague.goto("/anomalies?signal=cache_misses&route=/gone");
  await expect(rows(colleague)).toHaveCount(1);
  await expect(colleague.getByLabel("Signal")).toHaveValue("cache_misses");
  await expect(colleague.getByLabel("Route")).toHaveValue("/gone");
  await colleague.close();

  await page.getByLabel("Status").selectOption("acknowledged");
  await expect(page.getByText("No incidents match")).toBeVisible();
  await page.getByRole("main").getByRole("button", { name: "Clear filters" }).last().click();
  await expect(rows(page)).toHaveCount(5);
  await expect(page).toHaveURL(/\/anomalies$/);
});

test("older incidents load a page at a time", async ({ page, request }) => {
  await logIn(page, await signUp(request, "pages"));
  const tenantId = await tenantIdOf(page);
  await withDb(
    (sql) => sql`
      insert into incidents (tenant_id, route_prefix, signal, status, detector, summary, statistic,
        observed, peak, request_ids, started_at, last_seen_at, ended_at, expires_at, resolution)
      select ${tenantId}, '/old', 'error_rate', 'resolved', 'window', 's', 'share', 0.5, 0.5, '[]',
        now() - i * interval '1 hour', now(), now(), now(), 'recovered' from generate_series(1, 30) i`,
  );
  await page.goto("/anomalies");
  await expect(rows(page)).toHaveCount(25);
  await page.getByRole("button", { name: "Load older incidents" }).click();
  await expect(rows(page)).toHaveCount(30);
  await expect(page.getByRole("button", { name: "Load older incidents" })).toHaveCount(0);
});

test("an admin acknowledges and then resolves, and it says who did", async ({ page, request }) => {
  const account = await signUp(request, "triage");
  await logIn(page, account);
  const tenantId = await tenantIdOf(page);
  await insertIncident(tenantId, FAILING);
  await page.goto("/anomalies");
  await rows(page).getByRole("link").click();

  await page.getByRole("button", { name: "Acknowledge" }).click();
  await expect(page.getByRole("definition").filter({ hasText: `by ${account.email}` })).toBeVisible();
  await expect(page.getByRole("button", { name: "Acknowledge" })).toHaveCount(0);

  await page.getByRole("button", { name: "Resolve" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("This is final");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("button", { name: "Resolve" })).toBeVisible();
  await page.getByRole("button", { name: "Resolve" }).click();
  await dialog.getByRole("button", { name: "Resolve" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("/orders failed far more than usual");
  await expect(page.getByText(`${account.email} marked it as resolved.`)).toBeVisible();
  await expect(page.getByRole("button", { name: /Acknowledge|Resolve/ })).toHaveCount(0);

  await page.getByRole("link", { name: "All incidents" }).click();
  await expect(section(page, "Resolved").getByTestId("incident-row")).toContainText("Resolved by an admin");
});

test("a viewer reads everything, and sees why there is nothing to press", async ({ page, request, browser }) => {
  const admin = await browser.newPage();
  await logIn(admin, await signUp(request, "watched"));
  const id = await insertIncident(await tenantIdOf(admin), FAILING);
  await logIn(page, await joinTeam(admin, request, "watcher", "viewer"));
  await page.goto(`/anomalies/${id}`);
  await expect(page.getByTestId("incident-figures")).toContainText("45.0%");
  await expect(page.getByText("Read-only: an admin can change this")).toBeVisible();
  await expect(page.getByRole("button", { name: /Acknowledge|Resolve/ })).toHaveCount(0);
  await admin.close();
});

test.describe("two admins at once", () => {
  test.use({ expectedHttpErrors: [409] });

  test("the second is told, and the page shows what the first did", async ({ page, request, browser }) => {
    await logIn(page, await signUp(request, "race"));
    const id = await insertIncident(await tenantIdOf(page), FAILING);
    const other = await browser.newPage();
    const first = await joinTeam(page, request, "faster", "admin");
    await logIn(other, first);

    await page.goto(`/anomalies/${id}`);
    await expect(page.getByRole("button", { name: "Acknowledge" })).toBeVisible();
    const done = await other.request.patch(`${GATEWAY_URL}/incidents/${id}`, { data: { status: "resolved" } });
    expect(done.status()).toBe(200);

    await page.getByRole("button", { name: "Acknowledge" }).click();
    await expect(page.getByText("Incident is already resolved")).toBeVisible();
    await expect(page.getByText(`${first.email} marked it as resolved.`)).toBeVisible();
    await expect(page.getByRole("button", { name: /Acknowledge|Resolve/ })).toHaveCount(0);
    await other.close();
  });
});

test.describe("an address that leads nowhere", () => {
  test.use({ expectedHttpErrors: [404] });

  test("says so, also for another workspace's incident, and never shows it", async ({ page, request, browser }) => {
    const other = await browser.newPage();
    await logIn(other, await signUp(request, "neighbour"));
    const theirs = await insertIncident(await tenantIdOf(other), { ...FAILING, route: "/secret" });
    await other.close();
    await logIn(page, await signUp(request, "nowhere"));

    for (const id of [theirs, "00000000-0000-4000-8000-000000000000", "not-an-id"]) {
      await page.goto(`/anomalies/${id}`);
      await expect(page.getByText("This incident is not here")).toBeVisible();
      await expect(page.getByRole("main")).not.toContainText("/secret");
    }
    await page.getByRole("link", { name: "See all incidents" }).click();
    await expect(page.getByText("No incidents so far")).toBeVisible();
  });
});

test.describe("when loading fails", () => {
  test.use({ expectedHttpErrors: [500] });

  test("it is an error with a way to retry, and never an empty list", async ({ page, request }) => {
    test.setTimeout(120_000);
    await logIn(page, await signUp(request, "broken"));
    const id = await insertIncident(await tenantIdOf(page), FAILING);
    const main = page.getByRole("main");
    const fail = { status: 500, contentType: "application/json", body: JSON.stringify({ error: "INTERNAL_ERROR", message: "An unexpected error occurred" }) };

    await page.route("**/incidents?*", (route) => route.fulfill(fail));
    await page.goto("/anomalies");
    await expect(main.getByRole("button", { name: "Try again" }).first()).toBeVisible({ timeout: 30_000 });
    await expect(main).not.toContainText(/No incident/);
    await page.unroute("**/incidents?*");
    await main.getByRole("button", { name: "Try again" }).first().click();
    await expect(rows(page)).toHaveCount(1);

    // The incident is still useful when only its requests cannot be read.
    await page.route(`**/incidents/${id}/requests*`, (route) => route.fulfill(fail));
    await page.goto(`/anomalies/${id}`);
    await expect(page.getByTestId("incident-figures")).toBeVisible();
    await expect(main.getByRole("button", { name: "Try again" })).toBeVisible({ timeout: 30_000 });
    await expect(main).not.toContainText("No request in the log");

    await page.route(`**/incidents/${id}`, (route) => route.fulfill(fail));
    await page.goto(`/anomalies/${id}`);
    await expect(main.getByRole("button", { name: "Try again" })).toBeVisible({ timeout: 30_000 });
    await expect(main).not.toContainText("not here");
  });
});

test("says when the requests are no longer in the log, and does not link to nothing", async ({ page, request }) => {
  await logIn(page, await signUp(request, "expired"));
  const tenantId = await tenantIdOf(page);
  const gone = await insertIncident(tenantId, { ...FAILING, started: "20 days", ended: "19 days" });
  const partial = await insertIncident(tenantId, { ...FAILING, started: "8 days", ended: "6 days" });
  await insertRequestLogs(tenantId, [{ age: "6 days 12 hours", route: "/orders", status: 500 }]);

  await page.goto(`/anomalies/${gone}`);
  await expect(page.getByText("These requests are no longer in the log.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open the failed requests" })).toHaveCount(0);

  await page.goto(`/anomalies/${partial}`);
  await expect(page.getByText("Only the last 7 days are in the log.")).toBeVisible();
  await expect(page.getByTestId("affected-request")).toHaveCount(1);
  await page.getByRole("link", { name: "Open the failed requests" }).click();
  await expect(page.getByTestId("request-row")).toHaveCount(1);
});

test("what was flagged before incidents existed can still be read and triaged", async ({ page, request }) => {
  await logIn(page, await signUp(request, "legacy"));
  const tenantId = await tenantIdOf(page);
  await postAlert(request, tenantId);
  await withDb(async (sql) => {
    await sql`update anomalies set incident_id = null where tenant_id = ${tenantId}`;
    await sql`delete from incidents where tenant_id = ${tenantId}`;
  });
  await page.goto("/anomalies");
  await expect(page.getByText("No incidents so far")).toBeVisible();
  await expect(page.getByTestId("anomaly-row")).toBeHidden();
  await page.getByText("Flagged requests from before incidents").click();
  const row = page.getByTestId("anomaly-row");
  await row.getByRole("button", { name: FOREST_MESSAGE }).click();
  await expect(row.getByRole("list", { name: "SHAP attribution by feature" })).toBeVisible();
  await row.getByRole("button", { name: "Acknowledge" }).click();
  await expect(row).toContainText("Acknowledged");
  await page.reload();
  await page.getByText("Flagged requests from before incidents").click();
  await expect(row).toContainText("Acknowledged");
});
