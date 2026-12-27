import { env } from "../config/env.js";
import { upstreamInFlight } from "../monitoring/metrics.js";

const inFlight = new Map<string, number>();

/**
 * Counts a request against its tenant until the returned function is called, which can be
 * done more than once. Returns nothing if the tenant already has as many as it may have.
 *
 * A tenant's slow upstream keeps its requests open. Without a limit those would take up the
 * memory and sockets of this process, which every other tenant shares.
 */
export const takeSlot = (tenantId: string): (() => void) | undefined => {
  const count = inFlight.get(tenantId) ?? 0;
  if (count >= env.MAX_CONCURRENT_REQUESTS_PER_TENANT) return undefined;
  inFlight.set(tenantId, count + 1);
  upstreamInFlight.inc();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    upstreamInFlight.dec();
    const left = inFlight.get(tenantId)! - 1;
    if (left > 0) inFlight.set(tenantId, left);
    else inFlight.delete(tenantId);
  };
};
