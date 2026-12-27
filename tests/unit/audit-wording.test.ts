import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

/** The quoted names between two markers in a file. */
const names = (file: string, from: string, to: string, pattern: RegExp) => {
  const source = readFileSync(file, "utf8");
  const start = source.indexOf(from);
  return [...source.slice(start, source.indexOf(to, start)).matchAll(pattern)].map((match) => match[1]).sort();
};

// The dashboard is its own package and cannot import the type. Without wording, the
// Activity page shows the raw name.
it("the Activity page has wording for every audit action", () => {
  const actions = names("src/services/audit.service.ts", "type AuditAction", ";", /"([\w.]+)"/g);
  expect(actions.length).toBeGreaterThan(20);
  expect(names("frontend/lib/audit.ts", "const ACTIONS", "\n};", /^ {2}"([\w.]+)":/gm)).toEqual(actions);
});
