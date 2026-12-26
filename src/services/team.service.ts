import { and, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { accountLinks, users } from "../db/schema.js";
import { AppError } from "../lib/AppError.js";
import type { Role } from "../middleware/rbac.js";
import { recordAudit, type Actor, type Tx } from "./audit.service.js";

const publicColumns = {
  id: users.id,
  email: users.email,
  role: users.role,
  createdAt: users.createdAt,
};

/**
 * Locks the tenant's admin rows, so two concurrent demotions cannot each see the
 * other admin still present and leave the tenant with none.
 */
const assertNotLastAdmin = async (tx: Tx, tenantId: string, userId: string) => {
  const admins = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.tenantId, tenantId), eq(users.role, "admin")))
    .for("update");
  if (admins.length === 1 && admins[0].id === userId) {
    throw AppError.conflict("A tenant must keep at least one admin", "LAST_ADMIN");
  }
};

export const listMembers = (tenantId: string) =>
  db
    .select(publicColumns)
    .from(users)
    .where(eq(users.tenantId, tenantId))
    .orderBy(users.createdAt);

export async function updateMemberRole(actor: Actor, userId: string, role: Role) {
  return db.transaction(async (tx) => {
    if (role !== "admin") await assertNotLastAdmin(tx, actor.tenantId, userId);
    const own = and(eq(users.id, userId), eq(users.tenantId, actor.tenantId));
    const [before] = await tx.select({ role: users.role }).from(users).where(own).for("update");
    const [member] = await tx.update(users).set({ role }).where(own).returning(publicColumns);
    if (!member) throw AppError.notFound("Team member not found");
    // Links they made as an admin must not outlive the role that allowed them.
    if (role !== "admin") await tx.delete(accountLinks).where(eq(accountLinks.createdBy, userId));
    await recordAudit(tx, actor, "member.role_changed", userId, {
      email: member.email,
      from: before.role,
      to: role,
    });
    return member;
  });
}

export async function removeMember(actor: Actor, userId: string) {
  await db.transaction(async (tx) => {
    await assertNotLastAdmin(tx, actor.tenantId, userId);
    const [removed] = await tx
      .delete(users)
      .where(and(eq(users.id, userId), eq(users.tenantId, actor.tenantId)))
      .returning({ email: users.email });
    if (!removed) throw AppError.notFound("Team member not found");
    await recordAudit(tx, actor, "member.removed", userId, { email: removed.email });
  });
}
