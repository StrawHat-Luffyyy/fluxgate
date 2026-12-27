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
  date: "2026-12-27T12:40:41.161Z",
  cpu: "12th Gen Intel(R) Core(TM) i5-12450H",
  logicalCores: 12,
  rows: [
    {
      users: 50,
      direct: { requestsPerSecond: 31420, p50Ms: 1.07, p95Ms: 2.51, p99Ms: 3.07 },
      viaGateway: { requestsPerSecond: 1650, p50Ms: 24.22, p95Ms: 49.67, p99Ms: 65.04 },
    },
    {
      users: 200,
      direct: { requestsPerSecond: 28363, p50Ms: 7.03, p95Ms: 9.07, p99Ms: 13.76 },
      viaGateway: { requestsPerSecond: 1552, p50Ms: 107.72, p95Ms: 192.48, p99Ms: 216.45 },
    },
    {
      users: 500,
      direct: { requestsPerSecond: 25883, p50Ms: 19.15, p95Ms: 25.37, p99Ms: 32.21 },
      viaGateway: { requestsPerSecond: 1668, p50Ms: 256.08, p95Ms: 420.07, p99Ms: 463.46 },
    },
  ] satisfies { users: number; direct: Load; viaGateway: Load }[],
  enforcement: { sent: 2000, limit: 500, served: 500, limited: 1500 },
};

/** From the held-out set in ai-service/README.md. Synthetic incidents only: never show it without saying so. */
export const DETECTION = { recall: 0.955, errorSpikeRecall: 0.825 };
