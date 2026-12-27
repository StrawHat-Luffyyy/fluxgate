import { Hono } from "hono";
import { z } from "zod";
import { AppError } from "../lib/AppError.js";
import { isStorableDate, parseId, timeCursor } from "../lib/validate.js";
import { dashBoardAuth, type DashboardEnv } from "../middleware/dashBoardAuth.js";
import { requiredRole } from "../middleware/rbac.js";
import {
  getPreviousTotals,
  getPulse,
  getRequest,
  getRouteOutcomes,
  listRequests,
} from "../services/requests.service.js";

const DAY_MS = 24 * 60 * 60 * 1000;
// A day more than logs are kept, so that "the last 7 days" fits whatever the client's clock says.
const MAX_RANGE_MS = 8 * DAY_MS;

const instant = z.iso
  .datetime({ offset: true })
  .transform((raw) => new Date(raw))
  .refine(isStorableDate);
const latency = z.coerce.number().int().min(0).max(2_147_483_647);

const listQuery = z
  .object({
    from: instant.optional(),
    to: instant.optional(),
    // Postgres refuses a NUL in text, and no stored prefix has one.
    route: z.string().min(1).max(128).regex(/^[^\0]*$/).optional(),
    status: z
      .union([
        z.enum(["2xx", "3xx", "4xx", "5xx", "limited"]),
        z.coerce.number().int().min(100).max(599),
      ])
      .optional(),
    key: z.uuid().optional(),
    minLatencyMs: latency.optional(),
    maxLatencyMs: latency.optional(),
    cursor: timeCursor.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .transform(({ key, ...rest }) => ({
    ...rest,
    keyId: key,
    from: rest.from ?? new Date((rest.to?.getTime() ?? Date.now()) - DAY_MS),
  }));

const rangeQuery = z.enum(["1h", "24h", "7d"]).default("24h");

const requestsRouter = new Hono<DashboardEnv>();
requestsRouter.use("*", dashBoardAuth);

requestsRouter.get("/", requiredRole("viewer"), async (c) => {
  const query = listQuery.safeParse(c.req.query());
  if (!query.success) throw AppError.badRequest("Invalid query parameters", "VALIDATION_ERROR");
  const { from, to, limit } = query.data;
  const span = (to?.getTime() ?? Date.now()) - from.getTime();
  if (span <= 0 || span > MAX_RANGE_MS) {
    throw AppError.badRequest("The time range must be longer than 0 and at most 8 days", "VALIDATION_ERROR");
  }

  const rows = await listRequests(c.get("tenantId"), query.data);
  const last = rows.at(-1);
  return c.json({
    requests: rows.map(({ cursorAt: _, ...request }) => request),
    nextCursor: last && rows.length === limit ? `${last.cursorAt}_${last.requestId}` : null,
    // Send this back with the cursor: a default or relative start would drift between pages.
    from,
  });
});

requestsRouter.get("/pulse", requiredRole("viewer"), async (c) =>
  c.json(await getPulse(c.get("tenantId"))),
);

const parseRange = (raw: string | undefined) => {
  const range = rangeQuery.safeParse(raw);
  if (!range.success) throw AppError.badRequest("range must be 1h, 24h or 7d", "VALIDATION_ERROR");
  return range.data;
};

requestsRouter.get("/previous", requiredRole("viewer"), async (c) =>
  c.json(await getPreviousTotals(c.get("tenantId"), parseRange(c.req.query("range")))),
);

requestsRouter.get("/routes", requiredRole("viewer"), async (c) =>
  c.json(await getRouteOutcomes(c.get("tenantId"), parseRange(c.req.query("range")))),
);

requestsRouter.get("/:id", requiredRole("viewer"), async (c) =>
  c.json(await getRequest(c.get("tenantId"), parseId(c.req.param("id"), "Request"))),
);

export default requestsRouter;
