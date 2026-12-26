import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { cookieSecure } from "../config/env.js";
import { AppError } from "../lib/AppError.js";
import { createChildLogger } from "../lib/logger.js";
import { parseBody, parseId } from "../lib/validate.js";
import {
  dashBoardAuth,
  deviceOf,
  SESSION_COOKIE,
  type DashboardEnv,
} from "../middleware/dashBoardAuth.js";
import { failureLimiter, throttleByIp, tooManyAttempts } from "../middleware/throttle.js";
import { acceptLink, describeLink } from "../services/accountLink.service.js";
import {
  changePassword,
  getProfile,
  loginUser,
  normalizeEmail,
  signup,
} from "../services/auth.service.js";
import {
  endOtherSessions,
  endSession,
  findSession,
  listSessions,
  SESSION_MAX_AGE_SECONDS,
  sessionIdFrom,
} from "../services/session.service.js";

const log = createChildLogger("auth-routes");

const authRouter = new Hono<DashboardEnv>();

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;

// The limit per address does not stop guesses spread over many addresses. This does, at
// the cost that someone can keep an account from signing in, but not end its sessions.
const passwordFailures = failureLimiter("password", 20, FIFTEEN_MINUTES_MS);

const email = z.email().max(254);
// bcrypt only uses the first 72 bytes, so a longer password would be silently cut.
// Counted in bytes: z.string().max() counts characters, and many take more than one.
const newPassword = z
  .string()
  .min(10, "must be at least 10 characters")
  .refine((value) => Buffer.byteLength(value, "utf8") <= 72, "must be at most 72 bytes");

const signupSchema = z.object({
  tenantName: z.string().trim().min(2).max(80),
  email,
  password: newPassword,
});

const loginSchema = z.object({
  email,
  password: z.string().min(1).max(72),
});

const passwordSchema = z.object({
  currentPassword: z.string().min(1).max(72),
  newPassword,
});

const linkToken = z.string().min(1).max(128);

authRouter.post(
  "/signup",
  throttleByIp("signup", 20, FIFTEEN_MINUTES_MS),
  async (c) => {
    const user = await signup(await parseBody(c, signupSchema));
    return c.json({ success: true, user }, 201);
  },
);

const setSession = (c: Context, token: string) =>
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: cookieSecure,
    sameSite: "strict",
    maxAge: SESSION_MAX_AGE_SECONDS,
    path: "/",
  });

authRouter.post(
  "/login",
  throttleByIp("login", 30, FIFTEEN_MINUTES_MS),
  async (c) => {
    const input = await parseBody(c, loginSchema);
    // By the email as typed, whether or not it has an account, so this reveals nothing.
    const account = normalizeEmail(input.email);
    const retryAfterMs = await passwordFailures.take(account);
    if (retryAfterMs > 0) return tooManyAttempts(c, retryAfterMs);

    const token = await loginUser(input, deviceOf(c), c.get("requestId"));
    await passwordFailures.clear(account);
    setSession(c, token);
    return c.json({ message: "Login successful" }, 200);
  },
);

authRouter.post("/logout", async (c) => {
  const token = getCookie(c, SESSION_COOKIE);
  // Secure is needed here too: browsers ignore a __Host- cookie without it.
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure: cookieSecure });

  try {
    const id = token ? await sessionIdFrom(token) : null;
    const session = id ? await findSession(id) : undefined;
    if (id && session) {
      const { tenantId, userId, email } = session;
      const { ip } = deviceOf(c);
      await endSession({ tenantId, userId, email, ip, requestId: c.get("requestId") }, id);
    }
  } catch (err) {
    // The browser is signed out, but a copy of the cookie would still work. Say so.
    log.error({ err }, "Could not end the session on logout");
    return c.json(
      { error: "SESSION_NOT_ENDED", message: "Signed out here, but the session could not be ended on the server." },
      503,
    );
  }
  return c.json({ success: true, message: "Logged out" });
});

authRouter.get("/sessions", dashBoardAuth, async (c) => {
  const current = c.get("sessionId");
  const sessions = await listSessions(c.get("userId"));
  return c.json({ sessions: sessions.map((row) => ({ ...row, current: row.id === current })) });
});

/** Every session but this one. */
authRouter.delete("/sessions", dashBoardAuth, async (c) => {
  return c.json({ ended: await endOtherSessions(c.get("actor"), c.get("sessionId")) });
});

authRouter.delete("/sessions/:id", dashBoardAuth, async (c) => {
  const ended = await endSession(c.get("actor"), parseId(c.req.param("id"), "Session"));
  if (!ended) throw AppError.notFound("Session not found");
  return c.body(null, 204);
});

authRouter.post("/password", dashBoardAuth, async (c) => {
  const input = await parseBody(c, passwordSchema);
  // Shared with sign-in, so an open session does not allow unlimited guesses.
  const account = c.get("actor").email;
  const retryAfterMs = await passwordFailures.take(account);
  if (retryAfterMs > 0) return tooManyAttempts(c, retryAfterMs);

  await changePassword(c.get("actor"), c.get("sessionId"), input);
  await passwordFailures.clear(account);
  return c.body(null, 204);
});

// POST for both, so that the token is never in a URL, where it would be logged.
authRouter.post(
  "/link/preview",
  throttleByIp("link", 30, FIFTEEN_MINUTES_MS),
  async (c) => {
    const { token } = await parseBody(c, z.object({ token: linkToken }));
    return c.json({ link: await describeLink(token) });
  },
);

authRouter.post(
  "/link/accept",
  throttleByIp("link", 30, FIFTEEN_MINUTES_MS),
  async (c) => {
    const input = await parseBody(c, z.object({ token: linkToken, password: newPassword }));
    setSession(c, await acceptLink(input, deviceOf(c), c.get("requestId")));
    return c.json({ success: true });
  },
);

authRouter.get("/me", dashBoardAuth, async (c) => {
  return c.json({ user: await getProfile(c.get("userId")) });
});

export { newPassword, email as emailSchema };
export default authRouter;
