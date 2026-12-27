import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { alertSchema } from "../../src/routes/internal.js";

// ai-service/tests/test_contract.py checks that the consumer sends exactly these. The first
// is what the consumer sent before incidents, and is not to be changed.
const { fromBeforeIncidents, ...current } = JSON.parse(
  readFileSync(new URL("../fixtures/alerts.json", import.meta.url), "utf8"),
) as Record<string, { requestId: string }>;

/** The schema of the gateway before incidents, as it was. Not to be changed either. */
const oldSchema = z.object({
  tenantId: z.uuid(),
  alertType: z.string().min(1).max(64),
  requestId: z.string().min(1).max(128),
  detector: z.enum(["forest", "range_guard"]),
  score: z.number(),
  modelVersion: z.string().min(1).max(128),
  topFeature: z.string().min(1).max(64),
  topFeatureValue: z.number(),
  attribution: z.record(z.string(), z.number()),
  features: z.record(z.string(), z.number()),
  message: z.string().max(1024),
  detectedAt: z.iso.datetime({ offset: true }),
});

describe("the alert contract, whichever side is deployed first", () => {
  it("lets this gateway accept a consumer from before incidents", () => {
    expect(alertSchema.parse(fromBeforeIncidents)).toEqual(fromBeforeIncidents);
  });

  it.each(Object.entries(current))("lets a gateway from before incidents accept: %s", (_, alert) => {
    expect(oldSchema.safeParse(alert).error).toBeUndefined();
  });

  it.each(Object.entries(current))("keeps every field of: %s", (_, alert) => {
    expect(alertSchema.parse(alert)).toEqual(alert);
  });

  it("gives all reports of an episode one id, which is what an old gateway deduplicates on", () => {
    expect(current.windowFiring.requestId).toBe(current.windowResolved.requestId);
  });
});
