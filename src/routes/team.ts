import { Hono } from "hono";
import { z } from "zod";
import { parseBody, parseId } from "../lib/validate.js";
import { dashBoardAuth, type DashboardEnv } from "../middleware/dashBoardAuth.js";
import { requiredRole } from "../middleware/rbac.js";
import {
  createInvite,
  createResetLink,
  listInvites,
  revokeInvite,
} from "../services/accountLink.service.js";
import {
  listMembers,
  removeMember,
  updateMemberRole,
} from "../services/team.service.js";
import { emailSchema } from "./auth.js";

const role = z.enum(["admin", "viewer"]);

const teamRouter = new Hono<DashboardEnv>();
teamRouter.use("*", dashBoardAuth);

teamRouter.get("/", requiredRole("viewer"), async (c) => {
  return c.json({ members: await listMembers(c.get("tenantId")) });
});

// The tokens these two return go into links that the admin passes on. Nobody but the
// person the account belongs to ever knows its password.
teamRouter.post("/invites", requiredRole("admin"), async (c) => {
  const input = await parseBody(c, z.object({ email: emailSchema, role }));
  return c.json(await createInvite(c.get("actor"), input), 201);
});

teamRouter.get("/invites", requiredRole("admin"), async (c) => {
  return c.json({ invites: await listInvites(c.get("tenantId")) });
});

teamRouter.delete("/invites/:id", requiredRole("admin"), async (c) => {
  await revokeInvite(c.get("actor"), parseId(c.req.param("id"), "Invite"));
  return c.body(null, 204);
});

teamRouter.post("/:id/reset-link", requiredRole("admin"), async (c) => {
  const link = await createResetLink(c.get("actor"), parseId(c.req.param("id"), "Team member"));
  return c.json(link, 201);
});

teamRouter.patch("/:id", requiredRole("admin"), async (c) => {
  const input = await parseBody(c, z.object({ role }));
  const member = await updateMemberRole(
    c.get("actor"),
    parseId(c.req.param("id"), "Team member"),
    input.role,
  );
  return c.json({ member });
});

teamRouter.delete("/:id", requiredRole("admin"), async (c) => {
  await removeMember(c.get("actor"), parseId(c.req.param("id"), "Team member"));
  return c.body(null, 204);
});

export default teamRouter;
