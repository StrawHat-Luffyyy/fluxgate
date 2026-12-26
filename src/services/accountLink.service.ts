import { randomBytes } from "node:crypto";
import { and, asc, eq, gt } from "drizzle-orm";
import { db } from "../db/index.js";
import { accountLinks, sessions, tenants, users } from "../db/schema.js";
import { AppError } from "../lib/AppError.js";
import { isUniqueViolation } from "../lib/validate.js";
import type { Role } from "../middleware/rbac.js";
import { hashKey } from "../utils/crypto.js";
import { recordAudit, type Actor, type Tx } from "./audit.service.js";
import { hashPassword, normalizeEmail } from "./auth.service.js";
import { startSession, type Device } from "./session.service.js";

const INVITE_MS = 7 * 24 * 60 * 60 * 1000;
const RESET_MS = 24 * 60 * 60 * 1000;

const userExists = () =>
  AppError.conflict("An account with this email already exists", "USER_EXISTS");
// One answer for unknown, used, revoked and expired: which it was is not the caller's business.
const linkInvalid = () =>
  AppError.notFound("This link is not valid. It may have expired or been used.", "LINK_INVALID");

const publicInvite = {
  id: accountLinks.id,
  email: accountLinks.email,
  role: accountLinks.role,
  createdAt: accountLinks.createdAt,
  expiresAt: accountLinks.expiresAt,
};

/** Replaces any earlier link of the same kind for this person, which stops working. */
const issueLink = async (
  tx: Tx,
  actor: Actor,
  link: { kind: "invite" | "password_reset"; email: string; role: Role; userId: string | null; ttlMs: number },
) => {
  // Locks the admin's row, so a demotion either deletes this link or is seen here. Without
  // it, an admin losing the role could still get a link through.
  const [creator] = await tx
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, actor.userId))
    .for("share");
  if (creator?.role !== "admin") throw AppError.forbidden("Only an admin can create links");

  const token = randomBytes(32).toString("base64url");
  const values = {
    tokenHash: hashKey(token),
    role: link.role,
    userId: link.userId,
    createdBy: actor.userId,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + link.ttlMs),
  };
  const [row] = await tx
    .insert(accountLinks)
    .values({ tenantId: actor.tenantId, kind: link.kind, email: link.email, ...values })
    .onConflictDoUpdate({
      target: [accountLinks.tenantId, accountLinks.kind, accountLinks.email],
      set: values,
    })
    .returning(publicInvite);
  return { row, token };
};

export const listInvites = (tenantId: string) =>
  db
    .select(publicInvite)
    .from(accountLinks)
    .where(
      and(
        eq(accountLinks.tenantId, tenantId),
        eq(accountLinks.kind, "invite"),
        gt(accountLinks.expiresAt, new Date()),
      ),
    )
    .orderBy(asc(accountLinks.createdAt));

/** The token is returned once, here, for the admin to pass on. */
export const createInvite = (actor: Actor, input: { email: string; role: Role }) =>
  db.transaction(async (tx) => {
    const email = normalizeEmail(input.email);
    const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email));
    if (existing) throw userExists();
    const { row, token } = await issueLink(tx, actor, {
      kind: "invite",
      email,
      role: input.role,
      userId: null,
      ttlMs: INVITE_MS,
    });
    await recordAudit(tx, actor, "member.invited", row.id, { email, role: input.role });
    return { invite: row, token };
  });

export const revokeInvite = (actor: Actor, inviteId: string) =>
  db.transaction(async (tx) => {
    const [revoked] = await tx
      .delete(accountLinks)
      .where(
        and(
          eq(accountLinks.id, inviteId),
          eq(accountLinks.tenantId, actor.tenantId),
          eq(accountLinks.kind, "invite"),
        ),
      )
      .returning({ email: accountLinks.email });
    if (!revoked) throw AppError.notFound("Invite not found");
    await recordAudit(tx, actor, "member.invite_revoked", inviteId, { email: revoked.email });
  });

export const createResetLink = (actor: Actor, userId: string) =>
  db.transaction(async (tx) => {
    // It would let anyone at an open session take the account without its password.
    if (userId === actor.userId) {
      throw AppError.badRequest("Change your own password on the account page", "OWN_ACCOUNT");
    }
    const [member] = await tx
      .select({ email: users.email, role: users.role })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.tenantId, actor.tenantId)));
    if (!member) throw AppError.notFound("Team member not found");
    const { row, token } = await issueLink(tx, actor, {
      kind: "password_reset",
      ...member,
      userId,
      ttlMs: RESET_MS,
    });
    await recordAudit(tx, actor, "password.reset_link_created", userId, { email: member.email });
    return { email: member.email, expiresAt: row.expiresAt, token };
  });

const validLink = (token: string) =>
  and(eq(accountLinks.tokenHash, hashKey(token)), gt(accountLinks.expiresAt, new Date()));

export const describeLink = async (token: string) => {
  const [link] = await db
    .select({ kind: accountLinks.kind, email: accountLinks.email, tenantName: tenants.name })
    .from(accountLinks)
    .innerJoin(tenants, eq(accountLinks.tenantId, tenants.id))
    .where(validLink(token));
  if (!link) throw linkInvalid();
  return link;
};

/** Sets the password, signs the person in, and returns their session cookie value. */
export const acceptLink = async (
  input: { token: string; password: string },
  device: Device,
  requestId: string,
): Promise<string> => {
  await describeLink(input.token); // Before the hash, which is the expensive part.
  const passwordHash = await hashPassword(input.password);

  try {
    return await db.transaction(async (tx) => {
      // Deleting is what makes a link single-use: of two concurrent attempts, one gets it.
      const [link] = await tx.delete(accountLinks).where(validLink(input.token)).returning();
      if (!link) throw linkInvalid();

      let userId = link.userId;
      if (userId) {
        await tx.update(users).set({ passwordHash }).where(eq(users.id, userId));
        await tx.delete(sessions).where(eq(sessions.userId, userId));
      } else {
        const [created] = await tx
          .insert(users)
          .values({ tenantId: link.tenantId, email: link.email, passwordHash, role: link.role })
          .returning({ id: users.id });
        userId = created.id;
      }

      const actor = { tenantId: link.tenantId, userId, email: link.email, ip: device.ip, requestId };
      if (link.kind === "invite") {
        await recordAudit(tx, actor, "member.joined", userId, { role: link.role });
      } else {
        await recordAudit(tx, actor, "password.reset", userId);
      }
      return startSession(tx, userId, device);
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw userExists();
    throw err;
  }
};
