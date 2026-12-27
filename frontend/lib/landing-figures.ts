/**
 * Every measured figure on the landing page, as it is in the file it comes from.
 * tests/unit/landing-figures.test.ts fails when one no longer matches, and prints the new ones.
 */

export interface Load {
  requestsPerSecond: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

/** From docs/benchmarks/results.json, which `pnpm bench` writes. All of its HTTP rows. */
export const BENCHMARK = {
  date: "2026-11-06T14:31:47.518Z",
  cpu: "12th Gen Intel(R) Core(TM) i5-12450H",
  logicalCores: 12,
  rows: [
    {
      users: 50,
      direct: { requestsPerSecond: 12617, p50Ms: 3.31, p95Ms: 5.25, p99Ms: 9.57 },
      viaGateway: { requestsPerSecond: 534, p50Ms: 77.78, p95Ms: 142.74, p99Ms: 188.88 },
    },
    {
      users: 200,
      direct: { requestsPerSecond: 12231, p50Ms: 15.04, p95Ms: 24.77, p99Ms: 34.61 },
      viaGateway: { requestsPerSecond: 562, p50Ms: 301.07, p95Ms: 457.93, p99Ms: 1135.3 },
    },
    {
      users: 500,
      direct: { requestsPerSecond: 9482, p50Ms: 47.08, p95Ms: 75.26, p99Ms: 79.9 },
      viaGateway: { requestsPerSecond: 623, p50Ms: 468.15, p95Ms: 1019.85, p99Ms: 5829.87 },
    },
  ] satisfies { users: number; direct: Load; viaGateway: Load }[],
  enforcement: { sent: 2000, limit: 500, served: 500, limited: 1500 },
};

/** From the held-out set in ai-service/README.md. Synthetic incidents only: never show it without saying so. */
export const DETECTION = { recall: 0.955, errorSpikeRecall: 0.825 };
