import { and, desc, eq, gt, isNull, or } from "drizzle-orm";
import { db } from "../db/index.js";
import { apiKeys } from "../db/schema.js";
import { AppError } from "../lib/AppError.js";
import { createChildLogger } from "../lib/logger.js";
import { apiKeyCache } from "../middleware/auth.js";
import type { RateLimitConfig } from "../middleware/rateLimiter.js";
import { generateApiKey } from "../utils/crypto.js";
import { recordAudit, type Actor } from "./audit.service.js";

const log = createChildLogger("keys-service");

// keyHash is deliberately absent: it never leaves the database.
const publicColumns = {
  id: apiKeys.id,
  name: apiKeys.name,
  hint: apiKeys.hint,
  createdAt: apiKeys.createdAt,
  expiresAt: apiKeys.expiresAt,
  revokedAt: apiKeys.revokedAt,
  lastUsedAt: apiKeys.lastUsedAt,
  rateLimit: apiKeys.rateLimit,
  replacedBy: apiKeys.replacedBy,
};

export const listKeys = (tenantId: string) =>
  db
    .select(publicColumns)
    .from(apiKeys)
    .where(eq(apiKeys.tenantId, tenantId))
    .orderBy(desc(apiKeys.createdAt));

export interface CreateKeyInput {
  name: string;
  expiresInDays?: number;
  rateLimit?: RateLimitConfig | null;
}

const expiryFrom = (days?: number) =>
  days ? new Date(Date.now() + days * 24 * 60 * 60 * 1000) : null;

/** The raw key is returned once, here, and is not recoverable afterwards. */
export async function createApiKey(actor: Actor, input: CreateKeyInput) {
  const { tenantId } = actor;
  const { rawKey, hash, hint } = generateApiKey();
  const key = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(apiKeys)
      .values({
        tenantId,
        name: input.name,
        keyHash: hash,
        hint,
        expiresAt: expiryFrom(input.expiresInDays),
        rateLimit: input.rateLimit,
      })
      .returning(publicColumns);
    await recordAudit(tx, actor, "key.created", created.id, {
      name: created.name,
      hint,
      ...(created.rateLimit ? { rateLimit: created.rateLimit } : {}),
    });
    return created;
  });

  log.info({ tenantId, keyId: key.id, hint }, "API key created");
  return { key, rawKey };
}

/** Sets the key's own rate limit, or removes it with null. */
export async function updateApiKey(actor: Actor, keyId: string, rateLimit: RateLimitConfig | null) {
  const { tenantId } = actor;
  const { keyHash, ...key } = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(apiKeys)
      .set({ rateLimit })
      .where(and(eq(apiKeys.id, keyId), eq(apiKeys.tenantId, tenantId), isNull(apiKeys.revokedAt)))
      .returning({ ...publicColumns, keyHash: apiKeys.keyHash });
    if (!updated) throw AppError.notFound("Active API key not found");
    await recordAudit(tx, actor, "key.updated", keyId, { name: updated.name, hint: updated.hint, rateLimit });
    return updated;
  });

  await apiKeyCache.invalidate(keyHash);
  log.info({ tenantId, keyId }, "API key updated");
  return key;
}

export async function revokeApiKey(actor: Actor, keyId: string) {
  const { tenantId } = actor;
  const key = await db.transaction(async (tx) => {
    const [revoked] = await tx
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(apiKeys.id, keyId),
          eq(apiKeys.tenantId, tenantId),
          isNull(apiKeys.revokedAt),
        ),
      )
      .returning({ ...publicColumns, keyHash: apiKeys.keyHash });
    if (!revoked) throw AppError.notFound("Active API key not found");
    await recordAudit(tx, actor, "key.revoked", keyId, { name: revoked.name, hint: revoked.hint });
    return revoked;
  });

  const { keyHash, ...publicKey } = key;
  await apiKeyCache.invalidate(keyHash);
  log.info({ tenantId, keyId }, "API key revoked");
  return publicKey;
}

/**
 * Replaces a key with a new one that has the same settings. The old one stops working at
 * once, or after a grace period in which its users can change to the new one.
 */
export async function rotateApiKey(actor: Actor, keyId: string, gracePeriodMinutes = 0) {
  const { tenantId } = actor;
  const { rawKey, hash, hint } = generateApiKey();
  const now = new Date();

  const { oldHash, key } = await db.transaction(async (tx) => {
    // Locked, so that two rotations at once cannot both replace it.
    const [old] = await tx
      .select()
      .from(apiKeys)
      .where(
        and(
          eq(apiKeys.id, keyId),
          eq(apiKeys.tenantId, tenantId),
          isNull(apiKeys.revokedAt),
          isNull(apiKeys.replacedBy),
          or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, now)),
        ),
      )
      .for("update");
    if (!old) throw AppError.notFound("Active API key not found");

    const [created] = await tx
      .insert(apiKeys)
      .values({
        tenantId,
        name: old.name,
        keyHash: hash,
        hint,
        expiresAt: old.expiresAt,
        rateLimit: old.rateLimit,
      })
      .returning(publicColumns);

    const graceEndsAt = new Date(now.getTime() + gracePeriodMinutes * 60_000);
    // Never later than it would have stopped working anyway.
    const worksUntil = old.expiresAt && old.expiresAt < graceEndsAt ? old.expiresAt : graceEndsAt;
    await tx
      .update(apiKeys)
      .set({
        replacedBy: created.id,
        ...(gracePeriodMinutes > 0 ? { expiresAt: worksUntil } : { revokedAt: now }),
      })
      .where(and(eq(apiKeys.id, keyId), eq(apiKeys.tenantId, tenantId)));
    await recordAudit(tx, actor, "key.rotated", keyId, {
      name: old.name,
      newKeyId: created.id,
      hint,
      ...(gracePeriodMinutes > 0 ? { oldKeyWorksUntil: worksUntil.toISOString() } : {}),
    });
    return { oldHash: old.keyHash, key: created };
  });

  await apiKeyCache.invalidate(oldHash);
  log.info({ tenantId, oldKeyId: keyId, keyId: key.id }, "API key rotated");
  return { key, rawKey };
}
