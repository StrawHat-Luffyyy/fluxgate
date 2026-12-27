import { Hono } from "hono";
import { z } from "zod";
import { env } from "../config/env.js";
import { currentRequestContext, runWithRequestContext } from "../lib/requestContext.js";
import { verifySignature } from "../lib/signature.js";
import { recordAlert } from "../services/anomaly.service.js";

// Postgres stores no NUL in text. Rejected here it is a 400, which the consumer puts aside;
// from the database it would be a 500, which it retries for ever.
const text = (min: number, max: number) =>
  z.string().min(min).max(max).refine((value) => !value.includes("\0"), "Must not contain NUL");
const time = z.iso.datetime({ offset: true });
const values = z.record(text(1, 64), z.number());

// Names are bounded text and not enums, except where this gateway has to act on them: a
// newer consumer may know signals that it does not. See docs/adr/0005.
export const alertSchema = z.object({
  tenantId: z.uuid(),
  alertType: text(1, 64),
  requestId: text(1, 128),
  detector: text(1, 64),
  score: z.number(),
  modelVersion: text(1, 128),
  topFeature: text(1, 64),
  topFeatureValue: z.number(),
  attribution: values,
  features: values,
  message: text(0, 1024),
  detectedAt: time,

  // From here on optional, because an older consumer does not send them.
  signal: text(1, 64).optional(),
  routePrefix: text(1, 256).optional(),
  occurredAt: time.optional(),
  occurrences: z.number().int().min(1).max(1_000_000_000).optional(),
  baseline: z.number().optional(),
  threshold: z.number().optional(),
  // Set when a window detector is reporting, and not a single request.
  window: z
    .object({
      state: z.enum(["firing", "resolved"]),
      startedAt: time,
      windowEnd: time,
      endedAt: time,
      observed: z.number(),
      peak: z.number(),
      statistic: text(1, 64),
      requestIds: z.array(text(1, 128)).max(20),
      resolution: text(1, 64).optional(),
    })
    .optional(),
});

const internalRouter = new Hono();

/**
 * Called only by ai-service. Authenticated with an HMAC over the raw body instead
 * of a static bearer token, so that a captured request cannot be altered, and can
 * only be replayed within the signature's five-minute window.
 */
internalRouter.post("/alerts", async (c) => {
  const rawBody = await c.req.text();
  const signature = c.req.header("x-fluxgate-signature");
  if (!verifySignature(signature, env.INTERNAL_ALERT_SECRET, rawBody)) {
    return c.json({ error: "Unauthorized", message: "Invalid signature" }, 401);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return c.json({ error: "Bad Request", message: "Body must be JSON" }, 400);
  }
  const result = alertSchema.safeParse(parsed);
  if (!result.success) {
    return c.json({ error: "Bad Request", message: "Invalid alert payload" }, 400);
  }

  // Log and queue under the id of the request that caused the alert, not this call,
  // so one id follows it from the gateway through the consumer to the webhook.
  const context = currentRequestContext();
  const outcome = context
    ? await runWithRequestContext({ ...context, requestId: result.data.requestId }, () =>
        recordAlert(result.data),
      )
    : await recordAlert(result.data);
  return c.json({ success: true, ...outcome }, 202);
});

export default internalRouter;
