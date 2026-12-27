import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createTenant, resetState, type Session } from "./helpers.js";

let tenant: Session;
beforeAll(async () => {
  await resetState();
  tenant = await createTenant();
});

describe.each(["/audit", "/requests", "/incidents", `/incidents/${randomUUID()}/requests`])("%s", (path) => {
  it.each([
    "not-a-date",
    // Dates that JavaScript accepts and Postgres does not.
    "0000-01-01T00:00:00Z",
    "+012026-01-01T00:00:00Z",
    "-000001-01-01T00:00:00Z",
  ])("refuses a cursor at %s", async (time) => {
    const query = new URLSearchParams({ cursor: `${time}_${randomUUID()}` });
    const res = await tenant.request("GET", `${path}?${query}`);
    expect([res.status, await res.json()]).toEqual([400, expect.objectContaining({ error: "VALIDATION_ERROR" })]);
  });
});
