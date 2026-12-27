import { and, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { gatewayRoutes } from "../db/schema.js";
import { AppError } from "../lib/AppError.js";
import { captureException } from "../monitoring/sentry.js";
import { lookupCache } from "../redis/lookupCache.js";

/** A route's id in the cache. The tenant is part of it, so tenants cannot share an entry. */
export const routeCacheId = (tenantId: string, pathPrefix: string) => `${tenantId}:${pathPrefix}`;

/** Target URLs by tenant and path prefix. */
export const routeCache = lookupCache<string>({
  name: "route",
  load: async (id) => {
    const separator = id.indexOf(":");
    const [route] = await db
      .select({ targetUrl: gatewayRoutes.targetUrl })
      .from(gatewayRoutes)
      .where(
        and(
          eq(gatewayRoutes.tenantId, id.slice(0, separator)),
          eq(gatewayRoutes.pathPrefix, id.slice(separator + 1)),
        ),
      )
      .limit(1);
    return route?.targetUrl ?? null;
  },
  keepSeconds: 300,
  // Without a database, traffic keeps flowing to targets that were right a few minutes ago.
  maxStaleMs: 300_000,
});

export const resolveTarget = async (tenantId: string, pathPrefix: string): Promise<string | null> => {
  try {
    return await routeCache.get(routeCacheId(tenantId, pathPrefix));
  } catch (err) {
    // Our own outage. Reported as a 502 it would send the tenant to debug an upstream
    // that was never called.
    captureException(err, { tenantId, pathPrefix });
    throw AppError.serviceUnavailable("Routing is temporarily unavailable", "ROUTING_UNAVAILABLE");
  }
};
