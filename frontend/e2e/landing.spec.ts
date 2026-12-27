import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { FRONTEND_URL } from "./constants";
import { expect, GATEWAY_URL, logIn, signUp, test } from "./support";

const ROOT = path.resolve(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const HEADLINE = "API keys, rate limits and request analytics for the services you already run";

// A visitor who is not signed in gets a 401 when the page asks. Nothing else may go wrong.
test.use({ expectedHttpErrors: [401] });

const headline = (page: Page) => page.getByRole("heading", { level: 1, name: HEADLINE });

/** Through the whole page, so that every image loads and everything has had the chance to move. */
const scrollThrough = async (page: Page) => {
  const steps = await page.evaluate(() => Math.ceil(document.documentElement.scrollHeight / window.innerHeight));
  for (let i = 1; i <= steps; i += 1) {
    await page.evaluate((at) => window.scrollTo(0, at * window.innerHeight), i);
    await page.waitForTimeout(150);
  }
};

const watchLayout = (page: Page) =>
  page.addInitScript(() => {
    const seen = window as unknown as { shift: number };
    seen.shift = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        // Not hadRecentInput: nothing here follows input, and all of it counts.
        seen.shift += (entry as PerformanceEntry & { value: number }).value;
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
const layoutShift = (page: Page) => page.evaluate(() => (window as unknown as { shift: number }).shift);

test.describe("who sees it", () => {
  test("a visitor stays, and reaches sign-up, sign-in and the demo", async ({ page }) => {
    const asked = page.waitForResponse(`${GATEWAY_URL}/auth/me`);
    await page.goto("/");
    expect((await asked).status()).toBe(401);
    await page.waitForLoadState("networkidle");
    await expect(page).toHaveURL(`${FRONTEND_URL}/`);
    await expect(headline(page)).toBeVisible();

    await page.getByRole("link", { name: "Run the demo" }).click();
    await expect(page.getByRole("heading", { name: "Run all of it with one command" })).toBeInViewport();

    await page.getByRole("link", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.getByRole("link", { name: "FluxGate" }).click();
    await expect(page).toHaveURL(`${FRONTEND_URL}/`);
    await page.getByRole("link", { name: "Create a workspace" }).click();
    await expect(page).toHaveURL(/\/signup$/);
    await expect(page.getByLabel("Workspace name")).toBeVisible();
  });

  test("someone signed in goes on to the overview, and back does not trap them", async ({ page, request }) => {
    await page.goto("/login");
    await logIn(page, await signUp(request, "landing"));
    await page.goto("/");
    await expect(page).toHaveURL(/\/overview$/);
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/login$/);
  });

  test("a page the browser kept from before a sign-in asks again when it is shown", async ({ page, request }) => {
    const account = await signUp(request, "landingkept");
    const asked = page.waitForResponse(`${GATEWAY_URL}/auth/me`);
    await page.goto("/");
    expect((await asked).status()).toBe(401);
    // Signed in elsewhere, for instance in another tab.
    const { email, password } = account;
    const signedIn = await page.request.post(`${GATEWAY_URL}/auth/login`, { data: { email, password } });
    expect(signedIn.ok()).toBe(true);
    await expect(page).toHaveURL(`${FRONTEND_URL}/`);
    // What the browser sends when it restores a page. Headless Chromium does not keep any.
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await expect(page).toHaveURL(/\/overview$/);
  });

  test("signing in from a link to the start page still ends at the overview", async ({ page, request }) => {
    const account = await signUp(request, "landingnext");
    await page.goto("/login?next=%2F");
    await page.getByLabel("Email").fill(account.email);
    await page.getByLabel("Password").fill(account.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/overview$/);

    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await expect(page).toHaveURL(`${FRONTEND_URL}/`);
    await expect(headline(page)).toBeVisible();
  });
});

for (const size of [{ width: 1280, height: 800 }, { width: 360, height: 740 }]) {
  test(`at ${size.width} px, the page is there at once and nothing moves, with no answer from the gateway`, async ({ browser }) => {
    // Not the page fixture: its console guard fails on the refused connection.
    const context = await browser.newContext({ baseURL: FRONTEND_URL, viewport: size, hasTouch: size.width < 640 });
    const page = await context.newPage();
    await watchLayout(page);

    // One that accepts the question and never answers.
    let asked = 0;
    await page.route(`${GATEWAY_URL}/**`, () => void (asked += 1));
    await page.goto("/");
    await expect(headline(page)).toBeVisible();
    await expect.poll(() => asked).toBeGreaterThan(0);
    await scrollThrough(page);
    await expect(page.getByTestId("example-flow").locator("svg")).toBeVisible();
    expect(await layoutShift(page), "layout shift while the gateway hangs").toBeLessThan(0.1);

    // One that is down.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.route(`${GATEWAY_URL}/**`, (route) => route.abort("connectionrefused"));
    await page.goto("/");
    await scrollThrough(page);
    await expect(page).toHaveURL(`${FRONTEND_URL}/`);
    await expect(headline(page)).toBeVisible();
    expect(await layoutShift(page), "layout shift with the gateway down").toBeLessThan(0.1);
    await context.close();
  });
}

for (const width of [1280, 360]) {
  test(`at ${width} px, nothing moves for someone who has scrolled to the example before the scripts arrive`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await watchLayout(page);
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/_next/static/chunks/*.js", async (route) => {
      await released;
      await route.continue();
    });
    await page.goto("/", { waitUntil: "commit" });
    await page.getByTestId("example").evaluate((example) => example.scrollIntoView({ block: "start" }));
    await expect(page.getByTestId("example-flow").locator("svg")).toHaveCount(0);
    release();
    await expect(page.getByTestId("example-flow").locator("svg")).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(await layoutShift(page)).toBeLessThan(0.1);
  });
}

test("without scripts, everything can be read", async ({ browser }) => {
  const context = await browser.newContext({ baseURL: FRONTEND_URL, javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto("/");
  await expect(headline(page)).toBeVisible();
  for (const heading of await page.getByRole("heading").all()) await expect(heading).toBeVisible();
  await expect(page.getByTestId("benchmark").getByRole("row")).toHaveCount(7);
  await expect(page.getByRole("img", { name: /The Overview page/ })).toBeVisible();

  // The flow cannot be drawn. Its place is given up, and the same figures are in a table.
  await expect(page.getByTestId("example-flow")).toBeHidden();
  await expect(page.getByRole("button", { name: "Copy commands" })).toBeHidden();
  await page.getByText("The example as a table").click();
  await expect(page.getByRole("row", { name: "14:25 246 0 197 1" })).toBeVisible();
  await context.close();
});

test.describe("what it says", () => {
  const count = (value: number) => Math.round(value).toLocaleString("en-US");

  test("every row of the committed benchmark is shown, as measured", async ({ page }) => {
    const { http } = JSON.parse(read("docs/benchmarks/results.json"));
    type Row = { vus: number; requestsPerSecond: number; p50Ms: number; p95Ms: number; p99Ms: number };
    const cells = (name: string, row: Row) =>
      [name, ...[row.requestsPerSecond, row.p50Ms, row.p95Ms, row.p99Ms].map(count)];
    const expected = http.direct.flatMap((direct: Row, i: number) => [
      cells(`${direct.vus}, direct`, direct),
      cells(`${direct.vus}, through FluxGate`, http.viaGateway[i]),
    ]);
    await page.goto("/");
    const shown = await page
      .getByTestId("benchmark")
      .locator("tbody tr")
      .evaluateAll((rows) => rows.map((row) => [...row.children].map((cell) => cell.textContent)));
    expect(shown).toEqual(expected);
  });

  test("every other number is known, and matches its source", async ({ page }) => {
    const { environment, http } = JSON.parse(read("docs/benchmarks/results.json"));
    const { sent, limit, served, limited } = http.enforcement;
    const shares = http.direct.map((direct: { requestsPerSecond: number }, i: number) =>
      Math.round((100 * http.viaGateway[i].requestsPerSecond) / direct.requestsPerSecond),
    );
    const [least, most] = [Math.min(...shares), Math.max(...shares)];
    const day = new Date(environment.date).toLocaleDateString("en-GB", { dateStyle: "long", timeZone: "UTC" });

    // What the page says, where that is true, and what is there. Without a file, the text
    // itself was made from the results above. The detection figures have a unit test.
    const facts: [text: string, file?: string, found?: RegExp][] = [
      [`Measured on ${day} on one laptop (${environment.cpu}, ${environment.logicalCores} logical cores)`],
      [`it served ${least === most ? least : `${least} to ${most}`}% of the requests a second`],
      [`${count(sent)} requests were sent against a limit of ${count(limit)}: ${count(served)} passed, and ${count(limited)} got a 429`],
      ["The upstream returns 1 KB", "scripts/run-benchmarks.ts", /Buffer\.alloc\(1024/],
      ["unknown, revoked or expired gets a 401", "src/middleware/auth.ts", /401[\s\S]*refuse\("expired"/],
      ["a key that was checked in the last minute still works", "src/middleware/auth.ts", /maxStaleMs: 60_000/],
      ["Any other gets a 503", "tests/e2e/degraded.e2e.test.ts", /503/],
      ["A request over the limit gets a 429", "src/middleware/rateLimiter.ts", /429/],
      ["the caller gets a 502, and a 504 if it takes too long", "tests/integration/gateway.test.ts", /returns 504 when[\s\S]*returns 502 when/],
      ["preflight request gets a 401", "README.md", /preflight requests to `\/gateway` get a 401/],
      ["95.5% of incidents but only 82.5% of error spikes", "tests/unit/landing-figures.test.ts", /errorSpikeRecall/],
      ["a week of generated history", "src/demo/seed.ts", /HISTORY_DAYS = 7;/],
      ["http://localhost:3001", "docker-compose.yml", /127\.0\.0\.1:3001:3001/],
      ["http://localhost:3000", "docker-compose.yml", /127\.0\.0\.1:3000:3000/],
      ["http://localhost:3002", "docker-compose.yml", /127\.0\.0\.1:3002:3000/],
      ["http://localhost:9090", "docker-compose.yml", /127\.0\.0\.1:9090:9090/],
      ["admin@fluxgate-demo.example.com", "src/demo/constants.ts", /DEMO_ADMIN_EMAIL = "admin@fluxgate-demo\.example\.com"/],
      ["fluxgate-demo-password", "src/demo/constants.ts", /DEMO_PASSWORD = "fluxgate-demo-password"/],
    ];

    await page.goto("/");
    const text = await page.locator("body").evaluate((root) => {
      const copy = root.cloneNode(true) as HTMLElement;
      // The first is labelled as made up, and the test above covers the second.
      copy.querySelectorAll("[data-testid=example], [data-testid=benchmark], script").forEach((part) => part.remove());
      return (copy.textContent ?? "").replace(/\s+/g, " ");
    });
    let rest = text;
    for (const [said, file, found] of facts) {
      expect(text).toContain(said);
      if (file && found) expect(read(file), `${said}: ${file}`).toMatch(found);
      rest = rest.replaceAll(said, " ");
    }
    // Add a number to the page, and it has to be added above, with its source.
    expect(rest.match(/.{0,30}\d.{0,30}/g)).toBeNull();
  });

  test("detection results are never shown without saying what they were measured on", async ({ page }) => {
    await page.goto("/");
    const sentences = (await page.getByTestId("detection").innerText()).split(". ");
    const results = sentences.filter((sentence) => sentence.includes("%"));
    expect(results).toHaveLength(1);
    expect(results[0]).toContain("synthetic traffic, the only kind it has been tested with");
    expect(results[0]).toContain("of error spikes");
  });

  test("the example says that it is one, in words and on the chart", async ({ page }) => {
    await page.goto("/");
    const example = page.getByTestId("example");
    await expect(example).toContainText("An example with made-up figures");
    await expect(example.getByTestId("flow-readout")).toContainText("Example hour");
  });

  test("everything it cites exists", async ({ page }) => {
    await page.goto("/");
    const links = await page.locator('a[href*="/blob/main/"]').evaluateAll((all) => all.map((a) => a.getAttribute("href")!));
    expect(links.length).toBeGreaterThan(8);
    for (const link of links) {
      const [file, heading] = link.split("/blob/main/")[1].split("#");
      expect(existsSync(path.join(ROOT, file)), file).toBe(true);
      const titles = read(file).split(/\r?\n/).filter((line) => line.startsWith("#"));
      const slugs = titles.map((title) => title.replace(/^#+ /, "").toLowerCase().replaceAll(" ", "-"));
      if (heading) expect(slugs).toContain(heading);
    }
  });

  test("its title, description and Open Graph text are the page's own", async ({ page }) => {
    await page.goto("/");
    const summary = await page.locator("h1 + p").innerText();
    await expect(page).toHaveTitle(`FluxGate: ${HEADLINE}`);
    for (const [selector, content] of [
      ['meta[name="description"]', summary],
      ['meta[property="og:title"]', HEADLINE],
      ['meta[property="og:description"]', summary],
      ['meta[property="og:type"]', "website"],
      ['meta[property="og:site_name"]', "FluxGate"],
    ]) {
      await expect(page.locator(selector)).toHaveAttribute("content", content);
    }
  });
});

// Each in a browser of its own: one that has shown a theme takes its images from memory again.
for (const [theme, other] of [["light", "dark"], ["dark", "light"]] as const) {
  test.describe(`in the ${theme} theme`, () => {
    test.use({ colorScheme: theme });
    test("it asks nobody but this site and the gateway, and fetches the images of that theme only", async ({ page }) => {
      const urls: string[] = [];
      page.on("request", (request) => urls.push(request.url()));
      await page.goto("/");
      await scrollThrough(page);
      await page.waitForLoadState("networkidle");
      const elsewhere = urls.filter((url) => {
        const { origin, protocol } = new URL(url);
        return protocol !== "data:" && origin !== FRONTEND_URL && origin !== GATEWAY_URL;
      });
      expect(elsewhere).toEqual([]);
      expect(urls.filter((url) => url.startsWith(GATEWAY_URL))).toEqual([`${GATEWAY_URL}/auth/me`]);
      const images = urls.filter((url) => url.includes(".webp")).map((url) => path.basename(url));
      expect(images.filter((name) => name.includes(`-${theme}`))).toHaveLength(2);
      expect(images.filter((name) => name.includes(`-${other}`))).toEqual([]);
      for (const image of await page.getByRole("img", { name: /page of the dashboard/ }).all()) {
        expect(await image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
      }
    });
  });
}

test("no serious accessibility violations in either theme, on a desktop or a phone", async ({ page }) => {
  for (const size of [{ width: 1280, height: 800 }, { width: 360, height: 740 }]) {
    await page.setViewportSize(size);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.goto("/");
      await expect(page.getByTestId("example-flow").locator("svg")).toBeVisible();
      await page.getByText("The example as a table").click();
      const { violations } = await new AxeBuilder({ page }).analyze();
      expect(
        violations
          .filter(({ impact }) => impact === "serious" || impact === "critical")
          .map(({ id, nodes }) => `${id}: ${nodes.map((node) => node.target.join(" ")).join(", ")}`),
        `${size.width} px, ${colorScheme}`,
      ).toEqual([]);
    }
  }
});

test.describe("on a phone", () => {
  test.use({ expectedHttpErrors: [401, 404] });

  test("nothing overflows and every control is at least 44 px", async ({ page }) => {
    // The narrow one leaves room for text that is a little wider, as it is on Linux.
    for (const [width, where] of [360, 320].flatMap((width) =>
      ["/", "/login", "/signup", "/no-such-page"].map((where) => [width, where] as const),
    )) {
      await page.setViewportSize({ width, height: 740 });
      await page.goto(where);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      if (where === "/") await page.getByText("The example as a table").click();
      const problems = await page.evaluate(() => {
        const root = document.documentElement;
        const found = root.scrollWidth > root.clientWidth ? [`page is ${root.scrollWidth} px wide`] : [];
        for (const control of document.querySelectorAll<HTMLElement>("a[href], button, input, summary, [role=slider]")) {
          const { width, height } = control.getBoundingClientRect();
          // A link inside a sentence is as tall as its line, which WCAG 2.5.5 allows.
          const inSentence = control.matches("p a") && getComputedStyle(control).display === "inline";
          if (!inSentence && height > 1 && (width < 43.5 || height < 43.5)) {
            found.push(`${control.tagName} "${control.textContent?.trim()}" is ${Math.round(width)}x${Math.round(height)}`);
          }
        }
        return found;
      });
      expect(problems, `${where} at ${width} px`).toEqual([]);
    }
  });
});

test("with reduced motion, nothing can move", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await expect(page.getByTestId("example-flow").locator("svg")).toBeVisible();
  const moving = await page.evaluate(() =>
    [...document.querySelectorAll("*")]
      .map((element) => getComputedStyle(element))
      .filter(
        (style) =>
          /all|transform|translate|left|width|height/.test(style.transitionProperty) || style.animationName !== "none",
      ).length,
  );
  expect(moving).toBe(0);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).scrollBehavior)).toBe("auto");
});

// Their digits and separators are not the server's. The console guard fails on a mismatch.
for (const locale of ["de-DE", "ar-EG"]) {
  test.describe(`in a browser set to ${locale}`, () => {
    test.use({ locale });
    test("the page matches what the server sent", async ({ page }) => {
      await page.goto("/");
      await expect(page.getByTestId("example-flow").locator("svg")).toBeVisible();
      await page.waitForLoadState("networkidle");
    });
  });
}
