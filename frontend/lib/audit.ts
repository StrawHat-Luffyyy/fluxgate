import type { AuditEvent } from "./types";

type Details = Record<string, unknown>;

const text = (value: unknown) =>
  typeof value === "string" || typeof value === "number" ? String(value) : undefined;
const named = (value: unknown) => (text(value) ? ` ${text(value)}` : "");
const quoted = (value: unknown) => (text(value) ? ` “${text(value)}”` : "");
const list = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
const role = (value: unknown) => (value === "admin" ? "an admin" : "a viewer");

const FIELDS: Record<string, string> = {
  pathPrefix: "path prefix",
  targetUrl: "target",
  url: "URL",
  enabled: "status",
};
const changed = (value: unknown) => list(value).map((field) => FIELDS[field] ?? field).join(" and ");

const ACTIONS: Record<string, (details: Details) => string> = {
  "session.started": () => "Signed in",
  "session.ended": () => "Ended one of their sessions",
  "session.others_ended": (d) =>
    `Signed out ${text(d.count) ?? "all"} other ${d.count === 1 ? "session" : "sessions"}`,
  "password.changed": () => "Changed their password",
  "password.reset": () => "Set a new password with a reset link",
  "password.reset_link_created": (d) => `Created a password reset link for${named(d.email)}`,
  "member.invited": (d) => `Invited${named(d.email)} as ${role(d.role)}`,
  "member.invite_revoked": (d) => `Revoked the invite for${named(d.email)}`,
  "member.joined": (d) => `Joined as ${role(d.role)}`,
  "member.role_changed": (d) => `Made${named(d.email)} ${role(d.to)}`,
  "member.removed": (d) => `Removed${named(d.email)} from the team`,
  "key.created": (d) => `Created the API key${quoted(d.name)}`,
  "key.rotated": (d) => `Rotated the API key${quoted(d.name)}`,
  "key.updated": (d) =>
    `${d.rateLimit ? "Set a rate limit for" : "Removed the rate limit of"} the API key${quoted(d.name)}`,
  "key.revoked": (d) => `Revoked the API key${quoted(d.name)}`,
  "route.created": (d) => `Created the route${named(d.pathPrefix)}`,
  "route.updated": (d) => `Changed the ${changed(d.changed) || "settings"} of the route${named(d.pathPrefix)}`,
  "route.deleted": (d) => `Deleted the route${named(d.pathPrefix)}`,
  "rate_limit.updated": () => "Changed the rate limit",
  "webhook.created": (d) => `Added a webhook endpoint at${named(d.target)}`,
  "webhook.updated": (d) =>
    list(d.changed).length === 1 && list(d.changed)[0] === "enabled"
      ? `${d.enabled ? "Enabled" : "Disabled"} the webhook endpoint at${named(d.target)}`
      : `Changed the ${changed(d.changed) || "settings"} of the webhook endpoint at${named(d.target)}`,
  "webhook.deleted": (d) => `Deleted the webhook endpoint at${named(d.target)}`,
  "webhook.secret_rotated": () => "Rotated a webhook signing secret",
  "webhook.tested": () => "Sent a test webhook",
  "webhook.delivery_retried": () => "Retried a webhook delivery",
  "incident.status_changed": (d) => `Marked an incident as${named(d.status)}`,
  "anomaly.status_changed": (d) =>
    d.status === "open" ? "Reopened an anomaly" : `Marked an anomaly as${named(d.status)}`,
};

/** An action newer than this page still shows, under its raw name. */
export const describeEvent = ({ action, details }: AuditEvent) =>
  Object.hasOwn(ACTIONS, action) ? ACTIONS[action](details) : action;
