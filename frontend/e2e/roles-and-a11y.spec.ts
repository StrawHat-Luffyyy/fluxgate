import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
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
  uniqueEmail,
  withDb,
  type IncidentRow,
} from "./support";

const PAGES = [
  "/overview",
  "/requests",
  "/routes",
  "/keys",
  "/rate-limit",
  "/anomalies",
  "/webhooks",
  "/team",
  "/activity",
  "/account",
];

/** A workspace with one of everything, so read-only rows can be checked for actions. */
async function seedWorkspace(page: Page) {
  const tenantId = await tenantIdOf(page);
  await page.request.post(`${GATEWAY_URL}/admin/routes`, {
    data: { pathPrefix: "/orders", targetUrl: "http://127.0.0.1:9/" },
  });
  await page.request.post(`${GATEWAY_URL}/keys`, { data: { name: "ci-runner" } });
  // One of a pair with the same name, with a limit, and with an end so close that a grace
  // period is cut short: everything that the keys page can say about a key.
  const replaced = await page.request.post(`${GATEWAY_URL}/keys`, {
    data: {
      name: "a-partner-with-a-long-name-that-has-no-place-to-break-on-a-phone",
      expiresInDays: 1,
      rateLimit: { strategy: "leaky_bucket", capacity: 1_000_000, refillRate: 0.001, windowMs: 60_000 },
    },
  });
  await page.request.post(`${GATEWAY_URL}/keys/${(await replaced.json()).key.id}/rotate`, {
    data: { gracePeriodMinutes: 60 },
  });
  const retired = await page.request.post(`${GATEWAY_URL}/keys`, { data: { name: "retired" } });
  await page.request.delete(`${GATEWAY_URL}/keys/${(await retired.json()).key.id}`);
  await withDb((sql) => sql`update api_keys set last_used_at = now() - interval '2 hours' where tenant_id = ${tenantId}`);
  await page.request.post(`${GATEWAY_URL}/webhooks`, {
    data: { url: "http://127.0.0.1:9/hook" },
  });
  await page.request.post(`${GATEWAY_URL}/team/invites`, {
    data: { email: uniqueEmail("pending"), role: "viewer" },
  });
  await postAlert(page.request, tenantId, { routePrefix: "/orders" });
  const failing = { signal: "error_rate", statistic: "share", numbers: [0.004, 0.02, 0.312, 0.45] } satisfies Partial<IncidentRow>;
  await insertIncident(tenantId, { ...failing, acknowledgedBy: "someone-with-a-long-address@engineering.example.com" });
  await insertIncident(tenantId, { ...failing, route: "/a-very-long-route-prefix-that-has-no-place-to-break-on-a-phone", started: "2 hours", ended: "1 hour" });
  await insertIncident(tenantId, { ...failing, signal: "a_signal_with_a_long_name_that_this_page_does_not_know", statistic: "another_long_name_without_a_unit", started: "2 days", ended: "1 day", resolution: "quiet" });
  // One of the flagged requests is from before incidents.
  await postAlert(page.request, tenantId, { topFeature: "requestByteSize", topFeatureValue: 8_388_608 });
  await withDb(async (sql) => {
    await sql`update anomalies set incident_id = null where tenant_id = ${tenantId} and top_feature = 'requestByteSize'`;
    await sql`delete from incidents where tenant_id = ${tenantId} and statistic = 'requestByteSize'`;
  });
  await insertRequestLogs(tenantId, [
    { age: "2 minutes", route: "/orders" },
    { age: "3 minutes", route: "/orders", status: 503 },
    { age: "4 minutes", route: "/a-very-long-route-prefix-that-has-no-place-to-break-on-a-phone", limited: true },
    ...Array.from({ length: 30 }, (_, i) => ({ age: `${i} hours` })),
  ]);
}

/** States that a page only shows after something is opened. */
interface OpenedState {
  name: string;
  path: string;
  open: (page: Page) => Promise<void>;
}

const OPENED: OpenedState[] = [
  {
    name: "request details",
    path: "/requests",
    open: async (page) => {
      await page.getByTestId("request-row").first().getByRole("link").click();
      await expect(page.getByRole("heading", { name: "Related requests" })).toBeVisible();
    },
  },
  {
    name: "command palette",
    path: "/keys",
    open: async (page) => {
      await page.getByRole("button", { name: "Find or go to" }).filter({ visible: true }).click();
      await expect(page.getByRole("option").first()).toBeVisible();
    },
  },
  {
    name: "health rules",
    path: "/overview",
    open: async (page) => {
      await page.getByText("How this is judged").click();
    },
  },
];

/** The dialogs of the keys page, about the key that replaced another. */
const keyDialog = (name: string, button: string, prepare?: (page: Page) => Promise<unknown>) => ({
  name,
  path: "/keys",
  open: async (page: Page) => {
    await page.getByRole("button", { name: new RegExp(`^${button} a-partner`) }).last().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await prepare?.(page);
  },
});

OPENED.push(
  {
    name: "create key form with a limit",
    path: "/keys?new=1",
    open: async (page) => {
      await page.getByLabel("Rate limit for this key").selectOption("Sliding window");
      await expect(page.getByLabel("Window (seconds)")).toBeVisible();
    },
  },
  keyDialog("rotate dialog", "Rotate", async (page) => {
    await page.getByRole("button", { name: "Rotate key" }).click();
    await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
  }),
  keyDialog("rotate dialog, grace period cut short", "Rotate", async (page) => {
    await page.getByRole("radio", { name: "After a grace period" }).check();
    await expect(page.getByRole("dialog").getByRole("status")).toBeVisible();
  }),
  keyDialog("revoke dialog of a replaced key", "Revoke", (page) =>
    expect(page.getByRole("dialog")).toContainText("stops by itself"),
  ),
  keyDialog("key limit dialog", "Limit", async (page) => {
    await page.getByLabel("Capacity").fill("0");
    await page.getByRole("button", { name: "Save limit" }).click();
    await expect(page.getByText("Capacity must be between")).toBeVisible();
  }),
);

const INCIDENTS_OPENED: OpenedState[] = [
  {
    name: "active incident with affected requests",
    path: "/anomalies",
    open: async (page) => {
      await page.getByRole("link", { name: "/orders is failing far more than usual" }).click();
      await expect(page.getByTestId("affected-request")).toHaveCount(1);
    },
  },
  {
    name: "resolving an incident",
    path: "/anomalies",
    open: async (page) => {
      await page.getByRole("link", { name: "/orders is failing far more than usual" }).click();
      await page.getByRole("button", { name: "Resolve" }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
    },
  },
  {
    name: "incident with model details",
    path: "/anomalies",
    open: async (page) => {
      await page.getByRole("link", { name: "/orders had a request that took far longer than usual" }).click();
      await page.getByText("Model details").click();
      await expect(page.getByRole("list", { name: "SHAP attribution by feature" })).toBeVisible();
    },
  },
  {
    name: "resolved incident with long names",
    path: "/anomalies",
    open: async (page) => {
      await page.getByRole("link", { name: /unusual a signal with a long name/ }).click();
      await expect(page.getByRole("heading", { name: "What to look at next" })).toBeVisible();
    },
  },
  {
    name: "flagged requests from before incidents",
    path: "/anomalies",
    open: async (page) => {
      await page.getByText("Flagged requests from before incidents").click();
      await page.getByTestId("anomaly-row").getByRole("button").first().click();
      await expect(page.getByRole("list", { name: "SHAP attribution by feature" })).toBeVisible();
    },
  },
];

const seriousViolations = async (page: Page, where: string) => {
  const results = await new AxeBuilder({ page }).analyze();
  return results.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${where} ${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
};

test("a viewer sees the data but is offered no action the API would refuse", async ({
  page,
  request,
  browser,
}) => {
  const admin = await browser.newPage();
  await logIn(admin, await signUp(request, "roles"));
  await seedWorkspace(admin);
  const viewer = await joinTeam(admin, request, "viewer", "viewer");
  await logIn(page, viewer);

  await page.goto("/routes");
  await expect(page.getByTestId("route-/orders")).toBeVisible();
  await expect(page.getByText("Read-only: an admin can change this")).toBeVisible();
  await expect(page.getByRole("button", { name: /Create route/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Edit|Delete/ })).toHaveCount(0);

  await page.goto("/keys");
  await expect(page.getByTestId("key-ci-runner")).toBeVisible();
  await expect(page.getByRole("button", { name: /Create key|Limit|Rotate|Revoke/ })).toHaveCount(0);

  // An admin's link to a form opens the page, and not the form.
  for (const [path, row] of [["/routes?new=1", "route-/orders"], ["/keys?new=1", "key-ci-runner"]]) {
    await page.goto(path);
    await expect(page.getByTestId(row)).toBeVisible();
    await expect(page.getByTestId("identity")).toContainText("Viewer");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }

  await page.goto("/rate-limit");
  await expect(page.getByLabel("Capacity", { exact: true })).toBeDisabled();
  await expect(page.getByRole("radio", { name: /Token bucket/ })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Save changes" })).toHaveCount(0);

  await page.goto("/anomalies");
  await page.getByText("Flagged requests from before incidents").click();
  await expect(page.getByText("Read-only: an admin can change this")).toBeVisible();
  const row = page.getByTestId("anomaly-row");
  await row.getByRole("button", { name: FOREST_MESSAGE }).click();
  await expect(row.getByRole("list", { name: "SHAP attribution by feature" })).toBeVisible();
  await expect(row.getByRole("button", { name: /Acknowledge|Resolve|Reopen/ })).toHaveCount(0);
  await page.getByRole("link", { name: "/orders is failing far more than usual" }).click();
  await expect(page.getByText("Read-only: an admin can change this")).toBeVisible();
  await expect(page.getByRole("button", { name: /Acknowledge|Resolve/ })).toHaveCount(0);

  await page.goto("/webhooks");
  await expect(page.getByTestId("endpoint-row")).toBeVisible();
  await expect(page.getByRole("switch")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Add endpoint|test event|Edit|Delete/ })).toHaveCount(0);

  await page.goto("/team");
  await expect(page.getByTestId(`member-${viewer.email}`)).toBeVisible();
  await expect(page.getByRole("button", { name: /Invite|Reset|Remove/ })).toHaveCount(0);
  await expect(page.getByRole("combobox")).toHaveCount(0);
  await expect(page.getByText("Pending invites")).toHaveCount(0);

  await admin.close();
});

test.describe("demotion while the page is open", () => {
  test.use({ expectedHttpErrors: [403] });

  test("a 403 takes the admin actions away", async ({ page, request, browser }) => {
    const first = await signUp(request, "demoted");
    await logIn(page, first);

    const other = await browser.newPage();
    await logIn(other, first);
    await logIn(other, await joinTeam(other, request, "promoter", "admin"));

    await page.goto("/routes");
    await page.getByRole("button", { name: "Create your first route" }).click();
    await page.getByLabel("Path prefix").fill("late");
    await page.getByLabel("Target URL").fill("http://127.0.0.1:9/");

    // The other admin demotes this one before they press save.
    const team = await (await other.request.get(`${GATEWAY_URL}/team`)).json();
    const me = team.members.find((member: { email: string }) => member.email === first.email);
    const demoted = await other.request.patch(`${GATEWAY_URL}/team/${me.id}`, {
      data: { role: "viewer" },
    });
    expect(demoted.status()).toBe(200);

    await page.getByRole("dialog").getByRole("button", { name: "Create route" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "do not have permission" })).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();

    await expect(page.getByTestId("identity")).toContainText("Viewer");
    await expect(page.getByText("Read-only: an admin can change this")).toBeVisible();
    await expect(page.getByRole("button", { name: /Create/ })).toHaveCount(0);
    await other.close();
  });
});

test.describe("last admin", () => {
  test("cannot be demoted, which the gateway would refuse anyway", async ({ page, request }) => {
    const account = await signUp(request, "lastadmin");
    await logIn(page, account);
    await page.goto("/team");
    await expect(page.getByLabel(`Role for ${account.email}`)).toBeDisabled();

    // With a second admin it becomes available.
    await joinTeam(page, request, "second", "admin");
    await page.reload();
    await expect(page.getByLabel(`Role for ${account.email}`)).toBeEnabled();
  });
});

test("keyboard: dialogs trap focus, close on Esc and return focus", async ({ page, request }) => {
  await logIn(page, await signUp(request, "keyboard"));
  await page.goto("/keys");
  const trigger = page.getByRole("button", { name: "Create key" });
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Name")).toBeFocused();
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press("Tab");
    const inside = await page.evaluate(
      () =>
        document.activeElement === document.body ||
        Boolean(document.activeElement?.closest("dialog")),
    );
    expect(inside).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("no serious accessibility violations on any page, in either theme", async ({
  page,
  request,
}) => {
  // Ten pages and what opens on them, twice.
  test.setTimeout(180_000);
  await logIn(page, await signUp(request, "axe"));
  await seedWorkspace(page);

  for (const theme of ["light", "dark"]) {
    await page.addInitScript((value) => localStorage.setItem("fluxgate-theme", value), theme);
    for (const path of PAGES) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await page.waitForLoadState("networkidle");
      expect(await seriousViolations(page, `${path} [${theme}]`)).toEqual([]);
    }
    for (const { name, path, open } of OPENED) {
      await page.goto(path);
      await open(page);
      // Colours are measured once the arrival has finished fading in.
      await page.waitForTimeout(300);
      expect(await seriousViolations(page, `${name} [${theme}]`)).toEqual([]);
    }
  }
});

test("no serious accessibility violations in an incident, in either theme", async ({ page, request }) => {
  await logIn(page, await signUp(request, "axeincident"));
  await seedWorkspace(page);
  for (const theme of ["light", "dark"]) {
    await page.addInitScript((value) => localStorage.setItem("fluxgate-theme", value), theme);
    for (const { name, path, open } of INCIDENTS_OPENED) {
      await page.goto(path);
      await open(page);
      await page.waitForTimeout(300);
      expect(await seriousViolations(page, `${name} [${theme}]`)).toEqual([]);
    }
  }
});

test("a workspace being set up has no serious violations either", async ({ page, request }) => {
  await logIn(page, await signUp(request, "axesetup"));
  for (const theme of ["light", "dark"]) {
    await page.addInitScript((value) => localStorage.setItem("fluxgate-theme", value), theme);
    for (const path of ["/overview", "/requests", "/team"]) {
      await page.goto(path);
      await page.waitForLoadState("networkidle");
      expect(await seriousViolations(page, `${path} [${theme}]`)).toEqual([]);
    }
  }
});

test("on a phone, nothing overflows and every control is at least 44 px", async ({ page, request }) => {
  test.setTimeout(120_000);
  await logIn(page, await signUp(request, "phone"));
  await seedWorkspace(page);
  await page.setViewportSize({ width: 360, height: 740 });

  const check = async (where: string) => {
    const problems = await page.evaluate(() => {
      const found: string[] = [];
      const root = document.documentElement;
      if (root.scrollWidth > root.clientWidth) found.push(`page is ${root.scrollWidth} px wide`);
      const dialog = document.querySelector("dialog[open]");
      const controls = (dialog ?? document).querySelectorAll<HTMLElement>(
        'a[href], button, input, select, textarea, summary, [role="radio"], [role="switch"], [role="option"], td [tabindex="0"]',
      );
      for (const control of controls) {
        const box = control.getBoundingClientRect();
        const hidden = box.width <= 1 || box.height <= 1 || getComputedStyle(control).visibility === "hidden";
        // A link inside a sentence is as tall as its line, which WCAG 2.5.5 allows. A row's
        // link is stretched over the row, and the row is checked instead.
        const inSentence = control.matches("p a, li span a, td a") && getComputedStyle(control).display === "inline";
        if (hidden || inSentence) continue;
        const row = control.closest("[data-testid=request-row], [data-testid=incident-row]");
        // Likewise a radio inside its label, where a tap anywhere on the label selects it.
        const area = (row && control.tagName === "A" ? row : control.matches("[type=radio]") && control.closest("label")) || control;
        const target = area.getBoundingClientRect();
        if (target.width < 43.5 || target.height < 43.5) {
          const name = control.getAttribute("aria-label") ?? control.textContent?.trim().slice(0, 40);
          found.push(`${control.tagName} "${name}" is ${Math.round(target.width)}x${Math.round(target.height)}`);
        }
      }
      return found;
    });
    expect(problems, where).toEqual([]);
  };

  for (const path of PAGES) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await check(path);
  }
  for (const { name, path, open } of [...OPENED, ...INCIDENTS_OPENED]) {
    await page.goto(path);
    await open(page);
    await check(name);
  }
  await page.goto("/overview");
  await page.getByRole("button", { name: "Open navigation" }).click();
  await check("navigation");
  for (const path of ["/routes?new=1", "/keys?new=1"]) {
    await page.goto(path);
    await expect(page.getByRole("dialog")).toBeVisible();
    await check(path);
  }
});

test.describe("reduced motion", () => {
  test("arrivals fade in place, and nothing else changes", async ({ page, request }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await logIn(page, await signUp(request, "motion"));
    await page.goto("/keys?new=1");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const animation = () => dialog.evaluate((element) => getComputedStyle(element).animationName);
    expect(await animation()).toBe("fg-fade");
    const moving = await page.evaluate(() =>
      [...document.querySelectorAll("*")]
        .map((element) => getComputedStyle(element).transitionProperty)
        .filter((property) => /all|transform|translate|left|width|height/.test(property)),
    );
    expect(moving).toEqual([]);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    expect(await animation()).toBe("fg-rise");
  });
});

test("the theme switcher follows the radio group keyboard pattern", async ({ page, request }) => {
  await logIn(page, await signUp(request, "theme"));
  await page.goto("/keys");
  const group = page.getByRole("radiogroup", { name: "Theme" });
  await expect(group.getByRole("radio", { name: "Light" })).toHaveAttribute("tabindex", "-1");
  await group.getByRole("radio", { name: "System" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(group.getByRole("radio", { name: "Light" })).toBeFocused();
  await expect(group.getByRole("radio", { name: "Light" })).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});

test.describe("signed out pages", () => {
  test("have no serious accessibility violations", async ({ page, request, browser }) => {
    const admin = await browser.newPage();
    await logIn(admin, await signUp(request, "links"));
    const invited = await admin.request.post(`${GATEWAY_URL}/team/invites`, {
      data: { email: uniqueEmail("invited"), role: "viewer" },
    });
    const { token } = await invited.json();
    await admin.close();

    for (const path of ["/login", "/signup", "/accept", `/accept#${token}`]) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      const results = await new AxeBuilder({ page }).analyze();
      expect(
        results.violations.filter((v) => v.impact === "serious" || v.impact === "critical"),
      ).toEqual([]);
    }
  });
});
