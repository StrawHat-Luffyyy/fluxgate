import { randomBytes } from "node:crypto";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { webhookDeliveries, webhookEndpoints } from "../db/schema.js";
import { AppError } from "../lib/AppError.js";
import { createChildLogger } from "../lib/logger.js";
import { encryptSecret } from "../lib/secretBox.js";
import { assertPublicUrl } from "../lib/ssrf.js";
import { enqueueDelivery, enqueueRetry } from "../queue/webhookQueue.js";
import { auditableOrigin, recordAudit, type Actor } from "./audit.service.js";

const log = createChildLogger("webhook-service");

/** How long a rotated-out secret still signs, so that receivers can switch without a gap. */
export const SECRET_OVERLAP_MS = 24 * 60 * 60 * 1000;

const newSecret = () => `whsec_${randomBytes(24).toString("hex")}`;

const publicEndpoint = {
  id: webhookEndpoints.id,
  url: webhookEndpoints.url,
  enabledAt: webhookEndpoints.enabledAt,
  previousSecretExpiresAt: webhookEndpoints.previousSecretExpiresAt,
  createdAt: webhookEndpoints.createdAt,
  updatedAt: webhookEndpoints.updatedAt,
};

export const listEndpoints = (tenantId: string) =>
  db
    .select(publicEndpoint)
    .from(webhookEndpoints)
    .where(eq(webhookEndpoints.tenantId, tenantId))
    .orderBy(desc(webhookEndpoints.createdAt));

/** The signing secret is returned once, here, like an API key. */
export async function createEndpoint(actor: Actor, url: string) {
  const { tenantId } = actor;
  await assertPublicUrl(url);
  const secret = newSecret();
  const endpoint = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(webhookEndpoints)
      .values({ tenantId, url, encryptedSecret: encryptSecret(secret) })
      .returning(publicEndpoint);
    await recordAudit(tx, actor, "webhook.created", created.id, { target: auditableOrigin(url) });
    return created;
  });
  log.info({ tenantId, endpointId: endpoint.id }, "Webhook endpoint created");
  return { endpoint, secret };
}

/**
 * The old secret keeps signing alongside the new one for a while. Rotating again during
 * that time drops the oldest: at most two secrets are ever valid.
 */
export const rotateSecret = (actor: Actor, endpointId: string) =>
  db.transaction(async (tx) => {
    const own = and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.tenantId, actor.tenantId));
    const [current] = await tx
      .select({ encryptedSecret: webhookEndpoints.encryptedSecret })
      .from(webhookEndpoints)
      .where(own)
      .for("update");
    if (!current) throw AppError.notFound("Webhook endpoint not found");

    const secret = newSecret();
    const [endpoint] = await tx
      .update(webhookEndpoints)
      .set({
        encryptedSecret: encryptSecret(secret),
        previousEncryptedSecret: current.encryptedSecret,
        previousSecretExpiresAt: new Date(Date.now() + SECRET_OVERLAP_MS),
        updatedAt: new Date(),
      })
      .where(own)
      .returning(publicEndpoint);
    await recordAudit(tx, actor, "webhook.secret_rotated", endpointId);
    return { endpoint, secret };
  });

export async function updateEndpoint(
  actor: Actor,
  endpointId: string,
  changes: { url?: string; enabled?: boolean },
) {
  if (changes.url) await assertPublicUrl(changes.url);
  return db.transaction(async (tx) => {
    const [endpoint] = await tx
      .update(webhookEndpoints)
      .set({
        ...(changes.url ? { url: changes.url } : {}),
        ...(changes.enabled === undefined
          ? {}
          : { enabledAt: changes.enabled ? new Date() : null }),
        updatedAt: new Date(),
      })
      .where(and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.tenantId, actor.tenantId)))
      .returning(publicEndpoint);
    if (!endpoint) throw AppError.notFound("Webhook endpoint not found");
    await recordAudit(tx, actor, "webhook.updated", endpointId, {
      target: auditableOrigin(endpoint.url),
      enabled: endpoint.enabledAt !== null,
      changed: Object.keys(changes),
    });
    return endpoint;
  });
}

export const deleteEndpoint = (actor: Actor, endpointId: string) =>
  db.transaction(async (tx) => {
    const [removed] = await tx
      .delete(webhookEndpoints)
      .where(and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.tenantId, actor.tenantId)))
      .returning({ url: webhookEndpoints.url });
    if (!removed) throw AppError.notFound("Webhook endpoint not found");
    await recordAudit(tx, actor, "webhook.deleted", endpointId, { target: auditableOrigin(removed.url) });
  });

export const listDeliveries = (tenantId: string, limit = 50) =>
  db
    .select({
      id: webhookDeliveries.id,
      endpointId: webhookDeliveries.endpointId,
      eventType: webhookDeliveries.eventType,
      status: webhookDeliveries.status,
      attempts: webhookDeliveries.attempts,
      lastStatusCode: webhookDeliveries.lastStatusCode,
      lastError: webhookDeliveries.lastError,
      createdAt: webhookDeliveries.createdAt,
      deliveredAt: webhookDeliveries.deliveredAt,
    })
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.tenantId, tenantId))
    .orderBy(desc(webhookDeliveries.createdAt))
    .limit(limit);

type DbOrTx = Pick<typeof db, "select" | "insert">;

/**
 * Creates one delivery row per enabled endpoint. Takes a transaction so the rows
 * commit together with the event that caused them (a transactional outbox).
 */
export async function createDeliveries(
  tx: DbOrTx,
  tenantId: string,
  eventType: string,
  payload: Record<string, unknown>,
) {
  const endpoints = await tx
    .select({ id: webhookEndpoints.id })
    .from(webhookEndpoints)
    .where(and(eq(webhookEndpoints.tenantId, tenantId), isNotNull(webhookEndpoints.enabledAt)));
  if (endpoints.length === 0) return [];

  return tx
    .insert(webhookDeliveries)
    .values(endpoints.map(({ id }) => ({ tenantId, endpointId: id, eventType, payload })))
    .returning({ id: webhookDeliveries.id, tenantId: webhookDeliveries.tenantId });
}

/** Call after commit. Failures are left for the sweeper. */
export const enqueueDeliveries = (deliveries: { id: string; tenantId: string }[]) =>
  Promise.all(deliveries.map(({ id, tenantId }) => enqueueDelivery(id, tenantId)));

export async function sendTestEvent(actor: Actor, endpointId: string) {
  const { tenantId } = actor;
  const delivery = await db.transaction(async (tx) => {
    const [endpoint] = await tx
      .select({ id: webhookEndpoints.id })
      .from(webhookEndpoints)
      .where(and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.tenantId, tenantId)))
      .limit(1);
    if (!endpoint) throw AppError.notFound("Webhook endpoint not found");

    const [created] = await tx
      .insert(webhookDeliveries)
      .values({
        tenantId,
        endpointId,
        eventType: "webhook.test",
        payload: { message: "Test event from FluxGate" },
      })
      .returning({ id: webhookDeliveries.id });
    await recordAudit(tx, actor, "webhook.tested", endpointId, { deliveryId: created.id });
    return created;
  });
  await enqueueDelivery(delivery.id, tenantId);
  return delivery;
}

export async function retryDelivery(actor: Actor, deliveryId: string) {
  const delivery = await db.transaction(async (tx) => {
    const [retried] = await tx
      .update(webhookDeliveries)
      .set({
        status: "pending",
        attempts: 0,
        lastError: null,
        nextAttemptAt: sql`now()`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(webhookDeliveries.id, deliveryId),
          eq(webhookDeliveries.tenantId, actor.tenantId),
          eq(webhookDeliveries.status, "dead"),
        ),
      )
      .returning({ id: webhookDeliveries.id });
    if (!retried) throw AppError.notFound("Dead delivery not found");
    await recordAudit(tx, actor, "webhook.delivery_retried", deliveryId);
    return retried;
  });
  await enqueueRetry(delivery.id, actor.tenantId);
  return delivery;
}
