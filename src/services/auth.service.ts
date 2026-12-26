import { compare, hash, hashSync } from "@node-rs/bcrypt";
import { and, eq, ne } from "drizzle-orm";
import { db } from "../db/index.js";
import { accountLinks, sessions, tenants, users } from "../db/schema.js";
import { AppError } from "../lib/AppError.js";
import { createChildLogger } from "../lib/logger.js";
import { isUniqueViolation } from "../lib/validate.js";
import { recordAudit, type Actor } from "./audit.service.js";
import { startSession, type Device } from "./session.service.js";

const log = createChildLogger("auth-service");

const BCRYPT_ROUNDS = 10;

// Compared against when the email is unknown, so that a missing user takes as
// long as a wrong password and the login endpoint cannot be used to find accounts.
const DUMMY_HASH = hashSync("fluxgate-timing-equaliser", { cost: BCRYPT_ROUNDS });

// The native implementation hashes on the libuv thread pool. A JavaScript one runs on
// the event loop, where a burst of logins would stall every tenant's proxied traffic.
export const hashPassword = (password: string) => hash(password, { cost: BCRYPT_ROUNDS });

export const verifyPassword = (password: string, passwordHash: string) =>
  compare(password, passwordHash);

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

export interface SignupInput {
  tenantName: string;
  email: string;
  password: string;
}

/**
 * Creates a tenant and its first admin atomically. This is the only
 * unauthenticated way to create a user, and it can only create a new tenant:
 * joining an existing tenant requires an admin of that tenant (see team.service).
 */
export async function signup(input: SignupInput) {
  const email = normalizeEmail(input.email);
  const passwordHash = await hashPassword(input.password);

  try {
    const user = await db.transaction(async (tx) => {
      const [tenant] = await tx
        .insert(tenants)
        .values({ name: input.tenantName.trim() })
        .returning({ id: tenants.id });
      const [created] = await tx
        .insert(users)
        .values({ email, passwordHash, tenantId: tenant.id, role: "admin" })
        .returning({
          id: users.id,
          email: users.email,
          tenantId: users.tenantId,
          role: users.role,
          createdAt: users.createdAt,
        });
      return created;
    });
    log.info({ userId: user.id, tenantId: user.tenantId }, "Tenant and admin created");
    return user;
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw AppError.conflict("An account with this email already exists", "USER_EXISTS");
    }
    throw err;
  }
}

export interface LoginInput {
  email: string;
  password: string;
}

const invalidCredentials = () =>
  AppError.unauthorized("Invalid credentials", "INVALID_CREDENTIALS");

/** Returns the session cookie value. */
export async function loginUser(
  input: LoginInput,
  device: Device,
  requestId: string,
): Promise<string> {
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.email, normalizeEmail(input.email)))
    .limit(1);

  const isValid = await verifyPassword(input.password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !isValid) throw invalidCredentials();

  const token = await db.transaction(async (tx) => {
    // Checking a password takes a while, and it may have been changed meanwhile. The
    // change ends all sessions, so one started from the old password must not follow it.
    const [current] = await tx
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, user.id))
      .for("share");
    if (current?.passwordHash !== user.passwordHash) throw invalidCredentials();

    const { tenantId, id: userId, email } = user;
    await recordAudit(tx, { tenantId, userId, email, ip: device.ip, requestId }, "session.started", null);
    return startSession(tx, userId, device);
  });

  log.info({ userId: user.id }, "User logged in");
  return token;
}

/**
 * Ends every other session and cancels an unused reset link: the usual reason to change a
 * password is that someone else may have a way in.
 */
export async function changePassword(
  actor: Actor,
  sessionId: string,
  input: { currentPassword: string; newPassword: string },
) {
  const [user] = await db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, actor.userId));
  if (!user || !(await verifyPassword(input.currentPassword, user.passwordHash))) {
    // Not a 401, which tells the dashboard that the session has ended.
    throw AppError.badRequest("currentPassword: That is not your current password.", "VALIDATION_ERROR");
  }

  const passwordHash = await hashPassword(input.newPassword);
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(users)
      .set({ passwordHash })
      .where(and(eq(users.id, actor.userId), eq(users.passwordHash, user.passwordHash)))
      .returning({ id: users.id });
    if (updated.length === 0) {
      throw AppError.conflict("The password was just changed elsewhere", "PASSWORD_CHANGED");
    }
    await tx
      .delete(sessions)
      .where(and(eq(sessions.userId, actor.userId), ne(sessions.id, sessionId)));
    await tx.delete(accountLinks).where(eq(accountLinks.userId, actor.userId));
    await recordAudit(tx, actor, "password.changed", actor.userId);
  });
}

export async function getProfile(userId: string) {
  const [row] = await db
    .select({
      id: users.id,
      email: users.email,
      role: users.role,
      tenantId: users.tenantId,
      tenantName: tenants.name,
      plan: tenants.plan,
    })
    .from(users)
    .innerJoin(tenants, eq(users.tenantId, tenants.id))
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) throw AppError.notFound("User not found");
  return row;
}
