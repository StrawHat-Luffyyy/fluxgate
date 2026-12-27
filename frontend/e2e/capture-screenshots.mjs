// Captures the README's and the landing page's screenshots from a running `pnpm demo`:
//   pnpm --filter frontend exec node e2e/capture-screenshots.mjs           both
//   pnpm --filter frontend exec node e2e/capture-screenshots.mjs landing   one: landing or docs
// The landing page imports its images, so it shows new ones after the next build.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const BASE_URL = process.env.DEMO_URL ?? "http://localhost:3001";
const DOCS = path.resolve(import.meta.dirname, "../../docs/screenshots");
const LANDING = path.resolve(import.meta.dirname, "../components/landing/screenshots");
const PAGES = ["overview", "routes", "keys", "rate-limit", "anomalies", "webhooks", "team"];
const THEMES = ["dark", "light"];

const only = process.argv[2];
if (only && !["docs", "landing"].includes(only)) throw new Error(`Expected docs or landing, not ${only}`);

const browser = await chromium.launch();

const signIn = async (options) => {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.getByLabel("Email").fill("admin@fluxgate-demo.example.com");
  await page.getByLabel("Password").fill("fluxgate-demo-password");
  await page.keyboard.press("Enter");
  await page.waitForURL("**/overview");
  return page;
};

const settle = async (page) => {
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(800); // Chart entry animations.
};

const captureDocs = async () => {
  mkdirSync(DOCS, { recursive: true });
  for (const colorScheme of THEMES) {
    const page = await signIn({ viewport: { width: 1440, height: 900 }, colorScheme });
    // Light mode only needs one, to show the theme exists.
    for (const name of colorScheme === "dark" ? PAGES : ["overview"]) {
      await page.goto(`${BASE_URL}/${name}`);
      await settle(page);
      await page.screenshot({ path: path.join(DOCS, `${name}-${colorScheme}.png`) });
    }
    await page.context().close();
  }
};

/** What the landing page shows. Its text describes these, so keep the two in step. */
const SHOTS = {
  overview: async (page) => {
    await page.goto(`${BASE_URL}/overview`);
    await settle(page);
    // On a phone, past the page's heading, so that the chart is in the picture.
    if (page.viewportSize().width < 640) await page.evaluate(() => window.scrollTo(0, 160));
  },
  request: async (page) => {
    await page.goto(`${BASE_URL}/requests?status=5xx&range=24h`);
    await page.getByTestId("request-row").first().getByRole("link").first().click();
    await page.getByRole("heading", { name: "Related requests" }).waitFor();
  },
};
const SIZES = {
  desktop: { width: 1280, height: 800 },
  phone: { width: 390, height: 720 },
};

const captureLanding = async () => {
  mkdirSync(LANDING, { recursive: true });
  for (const colorScheme of THEMES) {
    for (const [device, viewport] of Object.entries(SIZES)) {
      const page = await signIn({
        viewport,
        colorScheme,
        deviceScaleFactor: 2,
        isMobile: device === "phone",
        hasTouch: device === "phone",
      });
      const cdp = await page.context().newCDPSession(page);
      for (const [name, open] of Object.entries(SHOTS)) {
        await open(page);
        await settle(page);
        // Playwright writes PNG and JPEG only, and a PNG is several times the size.
        const { data } = await cdp.send("Page.captureScreenshot", { format: "webp", quality: 80 });
        const file = path.join(LANDING, `${name}-${device}-${colorScheme}.webp`);
        writeFileSync(file, Buffer.from(data, "base64"));
      }
      await page.context().close();
    }
  }
};

if (only !== "landing") await captureDocs();
if (only !== "docs") await captureLanding();
await browser.close();
