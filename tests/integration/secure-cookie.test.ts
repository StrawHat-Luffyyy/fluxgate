import { beforeEach, expect, it, vi } from "vitest";

// Before env.ts is imported: what production sets, where HTTPS is certain.
vi.hoisted(() => {
  process.env.COOKIE_SECURE = "true";
});

const { default: app } = await import("../../src/app.js");
const { createTenant, PASSWORD, post, resetState } = await import("./helpers.js");

beforeEach(resetState);

it("uses a __Host- cookie, which another subdomain cannot plant", async () => {
  const { email, request } = await createTenant();
  const login = await post("/auth/login", { email, password: PASSWORD });
  const cookie = login.headers.get("set-cookie")!;
  // The prefix is only valid with Secure, Path=/ and no Domain.
  expect(cookie).toMatch(/^__Host-Fluxgate_session=/);
  expect(cookie).toMatch(/; Path=\/(;|$)/);
  expect(cookie).toMatch(/; HttpOnly/);
  expect(cookie).toMatch(/; Secure/);
  expect(cookie).toMatch(/; SameSite=Strict/);
  expect(cookie).not.toMatch(/Domain/i);

  const planted = cookie.split(";")[0].replace("__Host-", "");
  expect((await app.request("/keys", { headers: { Cookie: planted } })).status).toBe(401);

  const logout = await request("POST", "/auth/logout");
  expect(logout.headers.get("set-cookie")).toMatch(/^__Host-Fluxgate_session=;.*Max-Age=0.*Secure/);
});

it("tells browsers to stay on HTTPS", async () => {
  const { headers } = await app.request("/health/live");
  expect(headers.get("strict-transport-security")).toBe("max-age=31536000");
});
