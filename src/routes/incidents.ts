import { Hono } from "hono";
import { z } from "zod";
import { AppError } from "../lib/AppError.js";
import { parseBody, parseId, timeCursor } from "../lib/validate.js";
import { dashBoardAuth, type DashboardEnv } from "../middleware/dashBoardAuth.js";
import { requiredRole } from "../middleware/rbac.js";
import {
  changeIncidentStatus,
  getIncident,
  listIncidentRequests,
  listIncidents,
} from "../services/incident.service.js";

const page = z.object({
  // Both tables are written with JavaScript dates, so a Date loses nothing here.
  cursor: timeCursor.transform(({ createdAt, id }) => ({ at: new Date(createdAt), id })).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const filterText = z.string().min(1).max(256).refine((value) => !value.includes("\0"));
const listQuery = page.extend({
  // "active" is open or acknowledged: everything that is still going on.
  status: z.enum(["active", "open", "acknowledged", "resolved"]).optional(),
  signal: filterText.optional(),
  routePrefix: filterText.optional(),
});

const parseQuery = <T extends z.ZodType>(schema: T, query: Record<string, string>): z.output<T> => {
  const result = schema.safeParse(query);
  if (!result.success) throw AppError.badRequest("Invalid query parameters", "VALIDATION_ERROR");
  return result.data;
};

const encodeCursor = (at: Date, id: string) => `${at.toISOString()}_${id}`;

const incidentsRouter = new Hono<DashboardEnv>();
incidentsRouter.use("*", dashBoardAuth);

incidentsRouter.get("/", requiredRole("viewer"), async (c) => {
  const filter = parseQuery(listQuery, c.req.query());
  const result = await listIncidents(c.get("tenantId"), filter);
  const last = result.incidents.at(-1);
  return c.json({
    ...result,
    nextCursor:
      last && result.incidents.length === filter.limit ? encodeCursor(last.startedAt, last.id) : null,
  });
});

incidentsRouter.get("/:id", requiredRole("viewer"), async (c) => {
  const id = parseId(c.req.param("id"), "Incident");
  return c.json({ incident: await getIncident(c.get("tenantId"), id) });
});

incidentsRouter.get("/:id/requests", requiredRole("viewer"), async (c) => {
  const id = parseId(c.req.param("id"), "Incident");
  const options = parseQuery(page, c.req.query());
  const requests = await listIncidentRequests(c.get("tenantId"), id, options);
  const last = requests.at(-1);
  return c.json({
    requests,
    nextCursor: last && requests.length === options.limit ? encodeCursor(last.createdAt, last.requestId) : null,
  });
});

incidentsRouter.patch("/:id", requiredRole("admin"), async (c) => {
  const { status } = await parseBody(c, z.object({ status: z.enum(["acknowledged", "resolved"]) }));
  const id = parseId(c.req.param("id"), "Incident");
  return c.json({ incident: await changeIncidentStatus(c.get("actor"), id, status) });
});

export default incidentsRouter;
