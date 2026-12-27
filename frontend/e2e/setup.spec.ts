import { exec } from "node:child_process";
import { promisify } from "node:util";
import {
  expect,
  GATEWAY_URL,
  joinTeam,
  logIn,
  PASSWORD,
  signUp,
  startServer,
  test,
  uniqueEmail,
  viaGateway,
} from "./support";

test("a new user gets from sign-up to a proxied request by following the checklist", async ({ page }) => {
  test.setTimeout(120_000);
  const upstream = await startServer(() => ({ status: 200, body: '{"hello":"from upstream"}' }));

  await page.goto("/signup");
  await page.getByLabel("Workspace name").fill("E2E first run");
  await page.getByLabel("Email").fill(uniqueEmail("firstrun"));
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page).toHaveURL(/\/overview$/);

  const checklist = page.getByTestId("setup-checklist");
  const step = (name: string) => checklist.getByRole("listitem").filter({ has: page.getByRole("heading", { name }) });
  await expect(page.getByRole("heading", { name: "No traffic yet" })).toBeVisible();

  // Only what the checklist offers is used from here on.
  await checklist.getByRole("link", { name: "Create a route" }).click();
  await page.getByLabel("Path prefix").fill("hello");
  await page.getByLabel("Target URL").fill(upstream.url);
  await page.getByRole("dialog").getByRole("button", { name: "Create route" }).click();
  await expect(page.getByTestId("route-/hello")).toBeVisible();

  const strip = page.getByRole("region", { name: "Setup progress" });
  await expect(strip).toContainText("Setup: 1 of 3 done.");
  await strip.getByRole("link", { name: "Create an API key" }).click();
  await page.getByLabel("Name").fill("my-laptop");
  await page.getByRole("dialog").getByRole("button", { name: "Create key" }).click();

  // The command on screen, run by a real shell exactly as it was given.
  const command = (await page.getByRole("dialog").getByTestId("curl-command").textContent())!;
  await page.getByRole("button", { name: "I have stored it" }).click();
  await expect(strip).toContainText("Setup: 2 of 3 done.");
  await strip.getByRole("link", { name: "See how" }).click();
  await expect(step("Create a route")).toHaveAttribute("data-done", "true");
  await expect(step("Create an API key")).toHaveAttribute("data-done", "true");
  await expect(step("Send a request through the gateway")).toHaveAttribute("data-done", "false");

  // Not execSync, which would also stop the upstream above from answering.
  const { stdout } = await promisify(exec)(`${command} --silent`);
  expect(stdout).toBe('{"hello":"from upstream"}');
  expect(upstream.requests).toHaveLength(1);

  await expect(step("Send a request through the gateway")).toHaveAttribute("data-done", "true", { timeout: 20_000 });
  await checklist.getByRole("link", { name: "See the request" }).click();
  await expect(page.getByTestId("request-row")).toHaveCount(1);
  await expect(page.getByTestId("request-row")).toContainText("/hello");
  await expect(strip).toHaveCount(0);

  // The charts take over once the analytics cache has caught up.
  await page.goto("/overview");
  await expect(page.getByRole("figure", { name: /^Requests per hour: 1 / })).toBeVisible({ timeout: 40_000 });
  await expect(checklist).toHaveCount(0);
  await upstream.close();
});

test("a request that never reached the upstream does not complete setup", async ({ page, request }) => {
  await logIn(page, await signUp(request, "stray"));
  const key = (await (await page.request.post(`${GATEWAY_URL}/keys`, { data: { name: "k" } })).json()).apiKey;
  await page.request.post(`${GATEWAY_URL}/admin/routes`, {
    data: { pathPrefix: "/right", targetUrl: "http://127.0.0.1:9/" },
  });
  await page.goto("/overview");
  const last = page.getByTestId("setup-checklist").getByRole("listitem").last();
  await expect(last).toContainText("If the answer is 401, the key is wrong.");

  expect(await viaGateway(request, key, "/wrong/path")).toBe(404);
  await expect(last).toContainText("without calling your service", { timeout: 20_000 });
  await expect(last).toHaveAttribute("data-done", "false");
  await last.getByRole("link", { name: "See why" }).click();
  await page.getByTestId("request-row").getByRole("link").click();
  await expect(page.getByRole("complementary", { name: "Request details" })).toContainText("No route matched /wrong");
});

test("setup progress can be hidden for good, and a viewer is not asked to do it", async ({ page, request, browser }) => {
  await logIn(page, await signUp(request, "strip"));
  await page.goto("/team");
  const strip = page.getByRole("region", { name: "Setup progress" });
  await expect(strip).toContainText("Setup: 0 of 3 done.");
  await strip.getByRole("button", { name: "Hide setup progress" }).click();
  await expect(strip).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("identity")).toContainText("Admin");
  await expect(strip).toHaveCount(0);

  const viewer = await browser.newPage();
  await logIn(viewer, await joinTeam(page, request, "watcher", "viewer"));
  await viewer.goto("/overview");
  await expect(viewer.getByTestId("setup-checklist")).toBeVisible();
  await expect(viewer.getByText("An admin of this workspace does the first two steps.")).toBeVisible();
  await expect(viewer.getByRole("link", { name: /Create/ })).toHaveCount(0);
  // The API would refuse it, so the link that opens the form must not either.
  await viewer.goto("/routes?new=1");
  await expect(viewer.getByText("Read-only: an admin can change this")).toBeVisible();
  await expect(viewer.getByRole("dialog")).toHaveCount(0);
  await viewer.close();
});
