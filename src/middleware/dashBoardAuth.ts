import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { getCookie } from "hono/cookie";
import { cookieSecure } from "../config/env.js";
import { clientIpOf } from "../lib/clientIp.js";
import type { Actor } from "../services/audit.service.js";
import {
  findSession,
  sessionIdFrom,
  touchSession,
  type Device,
} from "../services/session.service.js";

export type DashboardEnv = {
  Variables: {
    tenantId: string;
    userId: string;
    userRole: "admin" | "viewer";
    sessionId: string;
    actor: Actor;
    requestId: string;
  };
};

const PLAIN_COOKIE = "Fluxgate_session";
const HOST_COOKIE = `__Host-${PLAIN_COOKIE}`;

// Browsers accept a __Host- cookie only from this exact host over HTTPS, so another
// subdomain cannot plant one. It needs Secure, which local HTTP does not have.
export const SESSION_COOKIE = cookieSecure ? HOST_COOKIE : PLAIN_COOKIE;

/** Every name the session may have, for keeping it away from upstreams. */
export const SESSION_COOKIE_NAMES: readonly string[] = [PLAIN_COOKIE, HOST_COOKIE];

export const deviceOf = (c: Context): Device => {
  const ip = clientIpOf(c);
  return { ip: ip === "unknown" ? null : ip, userAgent: c.req.header("user-agent") ?? null };
};

export const dashBoardAuth = createMiddleware<DashboardEnv>(async (c, next) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) {
    return c.json({ error: "Unauthorized", message: "No active session" }, 401);
  }

  const id = await sessionIdFrom(token);
  const session = id ? await findSession(id) : undefined;
  if (!id || !session) {
    return c.json(
      { error: "Unauthorized", message: "Invalid or expired session" },
      401,
    );
  }

  c.set("tenantId", session.tenantId);
  c.set("userId", session.userId);
  c.set("userRole", session.role);
  c.set("sessionId", id);
  c.set("actor", {
    tenantId: session.tenantId,
    userId: session.userId,
    email: session.email,
    ip: deviceOf(c).ip,
    requestId: c.get("requestId"),
  });
  touchSession(id, session.lastSeenAt);
  await next();
});
