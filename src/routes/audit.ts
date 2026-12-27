import { Hono } from "hono";
import { z } from "zod";
import { AppError } from "../lib/AppError.js";
import { timeCursor } from "../lib/validate.js";
import { dashBoardAuth, type DashboardEnv } from "../middleware/dashBoardAuth.js";
import { requiredRole } from "../middleware/rbac.js";
import { listAuditEvents } from "../services/audit.service.js";

const listQuery = z.object({
  cursor: timeCursor.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const auditRouter = new Hono<DashboardEnv>();
auditRouter.use("*", dashBoardAuth);

// Admins only: it has the IP address and activity of everyone in the team.
auditRouter.get("/", requiredRole("admin"), async (c) => {
  const query = listQuery.safeParse(c.req.query());
  if (!query.success) throw AppError.badRequest("Invalid query parameters", "VALIDATION_ERROR");
  const rows = await listAuditEvents(c.get("tenantId"), query.data.limit, query.data.cursor);
  const last = rows.at(-1);
  return c.json({
    events: rows.map(({ cursorAt: _, ...event }) => event),
    nextCursor: last && rows.length === query.data.limit ? `${last.cursorAt}_${last.id}` : null,
  });
});

export default auditRouter;
