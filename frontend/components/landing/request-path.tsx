import type { ReactNode } from "react";
import { SourceLink } from "./source-link";

const STEPS: { name: string; does: ReactNode; without: ReactNode; proof: { path: string; label: string } }[] = [
  {
    name: "Check the API key",
    does: "The key is hashed and looked up. A key that is unknown, revoked or expired gets a 401, and the request goes no further.",
    without: "If Postgres is down, a key that was checked in the last minute still works. Any other gets a 503.",
    proof: { path: "tests/e2e/degraded.e2e.test.ts", label: "Test with Postgres down" },
  },
  {
    name: "Record it",
    does: "The request log gets the route, method, status, latency, sizes and key, once the response has been sent. Query strings, headers and bodies are left out.",
    without: "If Kafka is down, traffic and the log go on. Events for incident detection wait in a buffer, and once it is full the oldest are dropped and counted.",
    proof: { path: "tests/unit/kafka-producer.test.ts", label: "Test with Kafka down" },
  },
  {
    name: "Apply the rate limit",
    does: "A token bucket, leaky bucket or sliding window, counted in Redis for the whole workspace, and for a key that has a limit of its own. A request over the limit gets a 429.",
    without: "If Redis is down, requests pass without a limit, and a header on each response says so.",
    proof: { path: "docs/adr/0001-rate-limiter-fails-open.md", label: "Why it lets requests through" },
  },
  {
    name: "Pass it on",
    does: "The first part of the path picks your service. The FluxGate key is removed, and addresses in private networks are refused.",
    without: "If your service cannot be reached the caller gets a 502, and a 504 if it takes too long. Both count as failed.",
    proof: { path: "tests/integration/gateway.test.ts", label: "Tests of the whole path" },
  },
];

/** In the order the gateway works, with what each step does when what it needs is missing. */
export function RequestPath() {
  return (
    <ol className="mt-8 rounded-lg border border-line bg-surface">
      {STEPS.map(({ name, does, without, proof }) => (
        <li
          key={name}
          className="grid gap-x-8 gap-y-2 border-b border-line p-4 last:border-b-0 sm:p-5 md:grid-cols-2 lg:grid-cols-[11rem_1fr_1fr]"
        >
          <h3 className="text-lg font-semibold tracking-tight md:col-span-2 lg:col-span-1">{name}</h3>
          <p className="text-base text-fg-2">{does}</p>
          <div className="text-base text-fg-2">
            <p>{without}</p>
            <p className="mt-1 text-sm">
              <SourceLink path={proof.path}>{proof.label}</SourceLink>
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}
