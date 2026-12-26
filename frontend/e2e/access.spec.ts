import type { Page } from "@playwright/test";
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
} from "./support";

const NEW_PASSWORD = "a-different-password";

/** Reads a value that is shown once, and closes the dialog. */
async function takeSecret(page: Page) {
  const value = await page.getByTestId("one-time-secret").innerText();
  await page.getByRole("button", { name: "I have stored it" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  return value;
}

test.describe("invites", () => {
  test.use({ expectedHttpErrors: [404] });

  test("an invited person chooses their own password and lands in the workspace", async ({
    page,
    request,
    browser,
  }) => {
    await logIn(page, await signUp(request, "inviter"));
    await page.goto("/team");
    const email = uniqueEmail("invited");
    await page.getByRole("button", { name: "Invite member" }).click();
    await page.getByLabel("Email").fill(email);
    await page.getByRole("button", { name: "Create invite link" }).click();
    const link = await takeSecret(page);
    await expect(page.getByTestId(`invite-${email}`)).toContainText("Viewer");

    const theirs = await (await browser.newContext()).newPage();
    const urls: string[] = [];
    theirs.on("request", (req) => urls.push(req.url()));
    await theirs.goto(link);
    await expect(theirs.getByRole("heading", { name: "Join E2E inviter" })).toBeVisible();
    await expect(theirs.getByLabel("Email")).toHaveValue(email);

    await theirs.getByLabel("Password").fill("short");
    await theirs.getByRole("button", { name: "Join workspace" }).click();
    await expect(theirs.getByText("Use at least 10 characters.")).toBeVisible();
    await theirs.getByLabel("Password").fill(PASSWORD);
    await theirs.getByRole("button", { name: "Join workspace" }).click();
    await theirs.waitForURL("**/overview");
    await expect(theirs.getByTestId("identity")).toContainText(email);
    await expect(theirs.getByTestId("identity")).toContainText("Viewer");

    // The token stayed in the fragment: no server saw it in a URL.
    const token = link.split("#")[1];
    expect(token.length).toBeGreaterThan(40);
    expect(urls.filter((url) => new URL(url).hash === "" && url.includes(token))).toEqual([]);

    await page.reload();
    await expect(page.getByTestId(`member-${email}`)).toBeVisible();
    await expect(page.getByTestId(`invite-${email}`)).toHaveCount(0);

    await page.goto(link);
    await expect(page.getByRole("heading", { name: "This link does not work" })).toBeVisible();
    await theirs.context().close();
  });

  test("an admin can replace a link and revoke an invite", async ({ page, request }) => {
    await logIn(page, await signUp(request, "revoker"));
    await page.goto("/team");
    const email = uniqueEmail("waiting");
    await page.getByRole("button", { name: "Invite member" }).click();
    await page.getByLabel("Email").fill(email);
    await page.getByRole("button", { name: "Create invite link" }).click();
    const first = await takeSecret(page);
    await page.getByRole("button", { name: `Replace the link for ${email}` }).click();
    const second = await takeSecret(page);
    expect(second).not.toBe(first);

    await page.getByRole("button", { name: `Revoke the invite for ${email}` }).click();
    await expect(page.getByTestId(`invite-${email}`)).toHaveCount(0);
    await page.goto(second);
    await expect(page.getByRole("heading", { name: "This link does not work" })).toBeVisible();
  });
});

test.describe("password reset", () => {
  test("a reset link sets a new password and signs the person out elsewhere", async ({
    page,
    request,
    browser,
  }) => {
    await logIn(page, await signUp(request, "resetter"));
    const member = await joinTeam(page, request, "forgetful", "viewer");
    const theirs = await (await browser.newContext()).newPage();
    await logIn(theirs, member);
    await theirs.goto("/keys");

    await page.goto("/team");
    await page.getByRole("button", { name: `Reset the password for ${member.email}` }).click();
    await page.getByRole("button", { name: "Create reset link" }).click();
    const link = await takeSecret(page);

    const phone = await (await browser.newContext()).newPage();
    await phone.goto(link);
    await expect(phone.getByRole("heading", { name: "Set a new password" })).toBeVisible();
    await phone.getByLabel("New password").fill(NEW_PASSWORD);
    await phone.getByRole("button", { name: "Set password" }).click();
    await phone.waitForURL("**/overview");

    // The browser that was already signed in is sent to sign in again.
    await theirs.goto("/keys");
    await theirs.waitForURL("**/login?next=%2Fkeys");
    await theirs.context().close();
    await phone.context().close();
  });
});

test.describe("account", () => {
  test.use({ expectedHttpErrors: [400] });

  test("changing the password asks for the current one and ends other sessions", async ({
    page,
    request,
    browser,
  }) => {
    const account = await signUp(request, "changer");
    await logIn(page, account);
    const other = await (await browser.newContext()).newPage();
    await logIn(other, account);

    await page.goto("/account");
    await expect(page.getByTestId("session-row")).toHaveCount(2);
    await page.getByLabel("Current password").fill("not-the-password");
    await page.getByLabel("New password").fill(NEW_PASSWORD);
    await page.getByRole("button", { name: "Change password" }).click();
    await expect(page.getByText("That is not your current password.")).toBeVisible();
    await expect(page.getByLabel("Current password")).toBeFocused();

    await page.getByLabel("Current password").fill(PASSWORD);
    await page.getByRole("button", { name: "Change password" }).click();
    await expect(page.getByText("Password changed.")).toBeVisible();
    await expect(page.getByTestId("session-row")).toHaveCount(1);
    expect((await other.request.get(`${GATEWAY_URL}/auth/me`)).status()).toBe(401);
    await logIn(other, { ...account, password: NEW_PASSWORD });
    await other.context().close();
  });

  test("sessions can be ended one at a time or all but this one", async ({
    page,
    request,
    browser,
  }) => {
    const account = await signUp(request, "sessions");
    await logIn(page, account);
    const contexts = await Promise.all([1, 2, 3].map(() => browser.newContext()));
    for (const context of contexts) await logIn(await context.newPage(), account);

    await page.goto("/account");
    await expect(page.getByTestId("session-row")).toHaveCount(4);
    await expect(page.getByText("This browser")).toHaveCount(1);
    await expect(page.getByTestId("session-row").first()).toContainText("Chrome on");
    await page.getByRole("button", { name: /^End the session/ }).first().click();
    await expect(page.getByTestId("session-row")).toHaveCount(3);

    await page.getByRole("button", { name: "Sign out everywhere else" }).click();
    await page.getByRole("button", { name: "Sign out others" }).click();
    await expect(page.getByTestId("session-row")).toHaveCount(1);
    for (const context of contexts) {
      expect((await context.request.get(`${GATEWAY_URL}/auth/me`)).status()).toBe(401);
      await context.close();
    }
  });

  test("signing out ends the session, not just the cookie", async ({ page, request }) => {
    await logIn(page, await signUp(request, "leaver"));
    await page.goto("/account");
    const cookies = await page.context().cookies(GATEWAY_URL);
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.waitForURL("**/login");
    await page.context().addCookies(cookies);
    expect((await page.request.get(`${GATEWAY_URL}/auth/me`)).status()).toBe(401);
  });
});

test("rotating a webhook secret signs with both until the old one expires", async ({
  page,
  request,
}) => {
  const receiver = await startServer(() => ({ status: 200 }));
  try {
    await logIn(page, await signUp(request, "rotator"));
    const url = `${receiver.url}/hook`;
    const created = await page.request.post(`${GATEWAY_URL}/webhooks`, { data: { url } });
    const { secret: old } = await created.json();
    await page.goto("/webhooks");
    await page.getByRole("button", { name: `Rotate the secret of ${url}` }).click();
    await page.getByRole("button", { name: "Rotate secret" }).click();
    const secret = await takeSecret(page);
    expect(secret).toMatch(/^whsec_/);
    expect(secret).not.toBe(old);
    await expect(page.getByTestId("endpoint-row")).toContainText("Old secret stops working");

    await page.getByRole("button", { name: `Send test event to ${url}` }).click();
    await expect.poll(() => receiver.requests.length).toBe(1);
    expect(receiver.requests[0].headers["x-fluxgate-signature"]).toMatch(
      /^t=\d+,v1=[0-9a-f]{64},v1=[0-9a-f]{64}$/,
    );
  } finally {
    await receiver.close();
  }
});

test("pages carry security headers, and injected markup cannot run a script", async ({ browser }) => {
  // Not the page fixture, which fails a test on the console error a blocked script logs.
  const page = await browser.newPage();
  const nonces = new Set<string>();
  for (const path of ["/login", "/login", "/overview", "/no-such-page"]) {
    const res = await page.request.get(path);
    const headers = res.headers();
    const policy = headers["content-security-policy"];
    nonces.add(/'nonce-([^']+)'/.exec(policy)?.[1] ?? "");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(/script-src[^;]*/.exec(policy)?.[0]).not.toContain("unsafe");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["x-frame-options"]).toBe("DENY");
  }
  expect(nonces.size).toBe(4); // A nonce that repeats could be copied into an attack.

  await page.goto("/login");
  const ran = await page.evaluate(async () => {
    const violated = new Promise((resolve) =>
      document.addEventListener("securitypolicyviolation", () => resolve("blocked"), { once: true }),
    );
    const holder = document.createElement("div");
    holder.innerHTML = `<img src="data:," onerror="window.injected = true">`;
    document.body.append(holder);
    return Promise.race([violated, new Promise((resolve) => setTimeout(() => resolve("ran"), 3000))]);
  });
  expect(ran).toBe("blocked");
  await page.close();
});
