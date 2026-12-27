import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { register } from "../../src/monitoring/metrics.js";

// When the rules fire is tested by ops/prometheus/alerts.test.yml, with promtool. This
// checks what promtool cannot know: a renamed metric would leave a rule that never fires.
const rules = readFileSync("ops/prometheus/alerts.yml", "utf8");
const runbook = readFileSync("docs/Runbook.md", "utf8");
const consumer = readFileSync("ai-service/metrics.py", "utf8");
const alerts = rules.split("- alert: ").slice(1).map((text) => ({ name: text.split(/\s/, 1)[0], text }));

describe("alert rules", () => {
  it("finds the rules", () => {
    expect(alerts.length).toBeGreaterThanOrEqual(5);
  });

  it.each(alerts)("$name links to its own runbook entry", ({ name, text }) => {
    expect(text).toMatch(new RegExp(`docs/Runbook\\.md#${name.toLowerCase()}\\s`));
    expect(runbook).toMatch(new RegExp(`^### ${name}\\r?$`, "m"));
  });

  it("only uses metrics that the consumer exports", () => {
    const prefix = /^PREFIX = "(\w+)"/m.exec(consumer)?.[1];
    const exported = [...consumer.matchAll(/^ {4}"(\w+)": \("/gm)].map(([, name]) => `${prefix}${name}`);
    const used = new Set(rules.match(/fluxgate_consumer_\w+/g));
    expect(used.size).toBeGreaterThan(0);
    expect(exported).toEqual(expect.arrayContaining([...used]));
  });

  it.each(["ops/prometheus", "ops/production"])("names jobs that %s/prometheus.yml has", (directory) => {
    const config = readFileSync(`${directory}/prometheus.yml`, "utf8");
    const jobs = [...config.matchAll(/job_name: (\S+)/g)].map(([, job]) => job);
    const used = [...rules.matchAll(/job="([^"]+)"/g)].map(([, job]) => job);
    expect(used.length).toBeGreaterThan(0);
    expect(jobs).toEqual(expect.arrayContaining(used));
  });

  it("only uses metrics that the gateway exports", () => {
    const used = new Set(rules.match(/fluxgate_(?!consumer_)\w+/g));
    expect(used.size).toBeGreaterThan(0);
    for (const name of used) {
      const base = name.replace(/_(bucket|sum|count)$/, "");
      expect(register.getSingleMetric(name) ?? register.getSingleMetric(base), name).toBeDefined();
    }
  });
});
