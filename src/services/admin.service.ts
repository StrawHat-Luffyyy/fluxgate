import { and, asc, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { gatewayRoutes } from "../db/schema.js";
import { AppError } from "../lib/AppError.js";
import { createChildLogger } from "../lib/logger.js";
import { assertPublicUrl } from "../lib/ssrf.js";
import { isUniqueViolation } from "../lib/validate.js";
import { routeCacheKey } from "../proxy/handler.js";
import { cacheDel } from "../redis/cache.js";
import { auditableOrigin, recordAudit, type Actor } from "./audit.service.js";

const log = createChildLogger("admin-service");

const conflict = (pathPrefix: string) =>
  AppError.conflict(`A route for ${pathPrefix} already exists`, "ROUTE_EXISTS");

export interface CreateRouteInput {
  pathPrefix: string;
  targetUrl: string;
}

export async function createGatewayRoute(actor: Actor, input: CreateRouteInput) {
  const { tenantId } = actor;
  const { pathPrefix, targetUrl } = input;
  await assertPublicUrl(targetUrl);

  try {
    const route = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(gatewayRoutes)
        .values({ tenantId, pathPrefix, targetUrl })
        .returning();
      await recordAudit(tx, actor, "route.created", created.id, {
        pathPrefix,
        target: auditableOrigin(targetUrl),
      });
      return created;
    });
    await cacheDel(routeCacheKey(tenantId, pathPrefix));
    log.info({ tenantId, pathPrefix }, "Gateway route created");
    return route;
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict(pathPrefix);
    throw err;
  }
}

export const getGatewayRoutes = (tenantId: string) =>
  db
    .select()
    .from(gatewayRoutes)
    .where(eq(gatewayRoutes.tenantId, tenantId))
    .orderBy(asc(gatewayRoutes.pathPrefix));

export async function updateGatewayRoute(
  actor: Actor,
  routeId: string,
  changes: { pathPrefix?: string; targetUrl?: string },
) {
  const { tenantId } = actor;
  if (changes.targetUrl) await assertPublicUrl(changes.targetUrl);

  const [existing] = await db
    .select({ pathPrefix: gatewayRoutes.pathPrefix })
    .from(gatewayRoutes)
    .where(and(eq(gatewayRoutes.id, routeId), eq(gatewayRoutes.tenantId, tenantId)))
    .limit(1);
  if (!existing) throw AppError.notFound("Route not found");

  try {
    const route = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(gatewayRoutes)
        .set({ ...changes, updatedAt: new Date() })
        .where(and(eq(gatewayRoutes.id, routeId), eq(gatewayRoutes.tenantId, tenantId)))
        .returning();
      if (!updated) throw AppError.notFound("Route not found");
      await recordAudit(tx, actor, "route.updated", routeId, {
        pathPrefix: updated.pathPrefix,
        target: auditableOrigin(updated.targetUrl),
        changed: Object.keys(changes),
      });
      return updated;
    });
    await cacheDel(
      routeCacheKey(tenantId, existing.pathPrefix),
      routeCacheKey(tenantId, route.pathPrefix),
    );
    return route;
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict(changes.pathPrefix ?? existing.pathPrefix);
    throw err;
  }
}

export async function deleteGatewayRoute(actor: Actor, routeId: string) {
  const { tenantId } = actor;
  const route = await db.transaction(async (tx) => {
    const [deleted] = await tx
      .delete(gatewayRoutes)
      .where(and(eq(gatewayRoutes.id, routeId), eq(gatewayRoutes.tenantId, tenantId)))
      .returning({ pathPrefix: gatewayRoutes.pathPrefix });
    if (!deleted) throw AppError.notFound("Route not found");
    await recordAudit(tx, actor, "route.deleted", routeId, { pathPrefix: deleted.pathPrefix });
    return deleted;
  });
  await cacheDel(routeCacheKey(tenantId, route.pathPrefix));
}
