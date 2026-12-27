import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { auditEvents } from "../db/schema.js";

/** Who is making a change. Built from the session, never from the request body. */
export interface Actor {
  tenantId: string;
  userId: string;
  email: string;
  ip: string | null;
  requestId: string;
}

export type AuditAction =
  | "session.started"
  | "session.ended"
  | "session.others_ended"
  | "password.changed"
  | "password.reset"
  | "password.reset_link_created"
  | "member.invited"
  | "member.invite_revoked"
  | "member.joined"
  | "member.role_changed"
  | "member.removed"
  | "key.created"
  | "key.updated"
  | "key.rotated"
  | "key.revoked"
  | "route.created"
  | "route.updated"
  | "route.deleted"
  | "rate_limit.updated"
  | "webhook.created"
  | "webhook.updated"
  | "webhook.deleted"
  | "webhook.secret_rotated"
  | "webhook.tested"
  | "webhook.delivery_retried"
  | "anomaly.status_changed"
  | "incident.status_changed";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Takes the transaction of the change it describes, so there is never a change without
 * a record of it, or a record of a change that was rolled back. Details must not contain
 * secrets: everyone with the admin role can read them.
 */
export const recordAudit = async (
  tx: Tx,
  actor: Actor,
  action: AuditAction,
  targetId: string | null,
  details: Record<string, unknown> = {},
) => {
  await tx.insert(auditEvents).values({
    tenantId: actor.tenantId,
    actorId: actor.userId,
    actorEmail: actor.email,
    ip: actor.ip,
    requestId: actor.requestId,
    action,
    targetId,
    details,
  });
};

/** Credentials can be in the user info, query or, for webhooks, the path of a URL. */
export const auditableOrigin = (url: string) => new URL(url).origin;

export interface AuditCursor {
  createdAt: string;
  id: string;
}

export const listAuditEvents = async (tenantId: string, limit: number, cursor?: AuditCursor) => {
  const conditions = [eq(auditEvents.tenantId, tenantId)];
  if (cursor) {
    conditions.push(
      sql`(${auditEvents.createdAt}, ${auditEvents.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`,
    );
  }
  return db
    .select({
      id: auditEvents.id,
      actorId: auditEvents.actorId,
      actorEmail: auditEvents.actorEmail,
      action: auditEvents.action,
      targetId: auditEvents.targetId,
      details: auditEvents.details,
      ip: auditEvents.ip,
      requestId: auditEvents.requestId,
      createdAt: auditEvents.createdAt,
      // Microseconds, which a JavaScript Date drops: rows written in the same
      // millisecond would otherwise be skipped or repeated at a page boundary.
      cursorAt: sql<string>`to_char(${auditEvents.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(auditEvents)
    .where(and(...conditions))
    .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
    .limit(limit);
};
