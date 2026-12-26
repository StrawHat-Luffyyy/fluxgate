import { and, desc, eq, gt, lt, ne } from "drizzle-orm";
import { sign, verify } from "hono/jwt";
import { z } from "zod";
import { env } from "../config/env.js";
import { db } from "../db/index.js";
import { accountLinks, sessions, users } from "../db/schema.js";
import { createChildLogger } from "../lib/logger.js";
import { recordAudit, type Actor, type Tx } from "./audit.service.js";

const log = createChildLogger("session-service");

export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24;
const LAST_SEEN_INTERVAL_MS = 5 * 60 * 1000;
const MAX_USER_AGENT = 256;

export interface Device {
  ip: string | null;
  userAgent: string | null;
}

/** Returns the cookie value: a signed reference to the session's row. */
export const startSession = async (tx: Tx, userId: string, device: Device): Promise<string> => {
  const expiresAt = new Date(Date.now() + SESSION_MAX_AGE_SECONDS * 1000);
  const [session] = await tx
    .insert(sessions)
    .values({
      userId,
      ip: device.ip,
      userAgent: device.userAgent?.slice(0, MAX_USER_AGENT) ?? null,
      expiresAt,
    })
    .returning({ id: sessions.id });
  return sign({ sid: session.id, exp: Math.floor(expiresAt.getTime() / 1000) }, env.JWT_SECRET);
};

const sessionId = z.uuid();

/** Checks the signature first, so a made-up cookie never costs a database query. */
export const sessionIdFrom = async (token: string): Promise<string | null> => {
  try {
    const payload = await verify(token, env.JWT_SECRET, { alg: "HS256" });
    return sessionId.safeParse(payload.sid).data ?? null;
  } catch {
    return null;
  }
};

/**
 * Role and tenant are read with the session on every request, so a demotion, a removal
 * or a sign-out applies on the next one.
 */
export const findSession = async (id: string) => {
  const [session] = await db
    .select({
      userId: users.id,
      email: users.email,
      role: users.role,
      tenantId: users.tenantId,
      lastSeenAt: sessions.lastSeenAt,
    })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(and(eq(sessions.id, id), gt(sessions.expiresAt, new Date())))
    .limit(1);
  return session;
};

/** Not awaited by callers. Written at most every few minutes, as it is only shown to people. */
export const touchSession = (id: string, lastSeenAt: Date) => {
  const now = Date.now();
  if (now - lastSeenAt.getTime() < LAST_SEEN_INTERVAL_MS) return;
  db.update(sessions)
    .set({ lastSeenAt: new Date(now) })
    .where(and(eq(sessions.id, id), lt(sessions.lastSeenAt, new Date(now - LAST_SEEN_INTERVAL_MS))))
    .catch((err) => log.warn({ err }, "Could not update session activity"));
};

export const listSessions = (userId: string) =>
  db
    .select({
      id: sessions.id,
      ip: sessions.ip,
      userAgent: sessions.userAgent,
      createdAt: sessions.createdAt,
      lastSeenAt: sessions.lastSeenAt,
    })
    .from(sessions)
    .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, new Date())))
    .orderBy(desc(sessions.lastSeenAt));

/** Only ever one of the actor's own sessions. Returns false if there is no such session. */
export const endSession = (actor: Actor, id: string) =>
  db.transaction(async (tx) => {
    const ended = await tx
      .delete(sessions)
      .where(and(eq(sessions.id, id), eq(sessions.userId, actor.userId)))
      .returning({ id: sessions.id });
    if (ended.length === 0) return false;
    await recordAudit(tx, actor, "session.ended", id);
    return true;
  });

/** Also cancels an unused reset link, which would let its holder back in. */
export const endOtherSessions = (actor: Actor, currentId: string) =>
  db.transaction(async (tx) => {
    const ended = await tx
      .delete(sessions)
      .where(and(eq(sessions.userId, actor.userId), ne(sessions.id, currentId)))
      .returning({ id: sessions.id });
    await tx.delete(accountLinks).where(eq(accountLinks.userId, actor.userId));
    await recordAudit(tx, actor, "session.others_ended", null, { count: ended.length });
    return ended.length;
  });
