import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { BENCHMARK, DETECTION } from "../../frontend/lib/landing-figures.js";

// The landing page is built without docs/, so its figures are a copy. After a new benchmark or
// evaluation this fails, and the difference it prints is what to change in that file.

interface Row {
  vus: number;
  requestsPerSecond: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

it("the landing page shows the committed benchmark, with every HTTP row", () => {
  const { environment, http } = JSON.parse(readFileSync("docs/benchmarks/results.json", "utf8"));
  const load = ({ requestsPerSecond, p50Ms, p95Ms, p99Ms }: Row) => ({ requestsPerSecond, p50Ms, p95Ms, p99Ms });
  expect(http.viaGateway.map((row: Row) => row.vus)).toEqual(http.direct.map((row: Row) => row.vus));
  expect(BENCHMARK).toEqual({
    date: environment.date,
    cpu: environment.cpu,
    logicalCores: environment.logicalCores,
    rows: http.direct.map((direct: Row, i: number) => ({
      users: direct.vus,
      direct: load(direct),
      viaGateway: load(http.viaGateway[i]),
    })),
    enforcement: http.enforcement,
  });
});

it("the landing page shows the detection results in ai-service/README.md", () => {
  const readme = readFileSync("ai-service/README.md", "utf8");
  // The last column holds the current detectors.
  const result = (row: string) => {
    const line = readme.split(/\r?\n/).find((text) => text.startsWith(`| ${row} |`));
    return Number(/([\d.]+)/.exec(line?.split("|").at(-2) ?? "")?.[1]);
  };
  expect(DETECTION).toEqual({
    recall: result("Recall, all incidents"),
    errorSpikeRecall: result("Error spike"),
  });
});
