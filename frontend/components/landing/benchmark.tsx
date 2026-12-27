import { FlowBar } from "@/components/flow";
import { BENCHMARK, type Load } from "@/lib/landing-figures";
import { SourceLink } from "./source-link";

// A fixed locale: this is written on the server, for every visitor.
const count = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const day = new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "UTC" });

const COLUMNS: { label: string; of: (load: Load) => number }[] = [
  { label: "Requests a second", of: (load) => load.requestsPerSecond },
  { label: "Median ms", of: (load) => load.p50Ms },
  { label: "p95 ms", of: (load) => load.p95Ms },
  { label: "p99 ms", of: (load) => load.p99Ms },
];

const shares = BENCHMARK.rows.map(
  ({ direct, viaGateway }) => (100 * viaGateway.requestsPerSecond) / direct.requestsPerSecond,
);
const [least, most] = [Math.min(...shares), Math.max(...shares)].map((share) => count.format(share));

export function Benchmark() {
  const { sent, limit, served, limited } = BENCHMARK.enforcement;
  return (
    <>
      <div className="mt-3 max-w-[70ch] space-y-3 text-lg text-fg-2">
        <p>
          Measured on {day.format(new Date(BENCHMARK.date))} on one laptop ({BENCHMARK.cpu}, {BENCHMARK.logicalCores}{" "}
          logical cores). The load generator, the gateway and the upstream shared it, so compare the rows with each
          other. They do not say what a server would do.
        </p>
        <p>
          The upstream returns 1 KB and does nothing else. Through one gateway process it served{" "}
          {least === most ? least : `${least} to ${most}`}% of the requests a second that it serves without one.
        </p>
      </div>

      <div className="mt-6 rounded-lg border border-line bg-surface">
        <table className="w-full border-collapse text-sm tabular-nums" data-testid="benchmark">
          <caption className="sr-only">Every load that was measured, without and with the gateway</caption>
          <thead>
            <tr className="border-b border-line text-xs text-fg-3">
              <th scope="col" className="py-2 pr-1 pl-3 text-left font-medium sm:pl-4">
                Clients at once
              </th>
              {COLUMNS.map(({ label }) => (
                <th key={label} scope="col" className="px-1 py-2 text-right font-medium last:pr-3 sm:last:pr-4">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          {BENCHMARK.rows.map(({ users, direct, viaGateway }) => (
            <tbody key={users} className="border-b border-line last:border-b-0">
              {[
                { name: `${users}, direct`, load: direct },
                { name: `${users}, through FluxGate`, load: viaGateway },
              ].map(({ name, load }) => (
                <tr key={name} className={load === viaGateway ? "font-medium" : "text-fg-2"}>
                  <th scope="row" className="py-2 pr-1 pl-3 text-left font-[inherit] sm:pl-4">
                    {name}
                  </th>
                  {COLUMNS.map(({ label, of }) => (
                    <td key={label} className="px-1 py-2 text-right last:pr-3 sm:last:pr-4">
                      {count.format(of(load))}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          ))}
        </table>
      </div>

      <div className="mt-8 max-w-[70ch]" data-testid="enforcement">
        <h3 className="text-lg font-semibold tracking-tight">The rate limit under load</h3>
        <p className="mt-1 text-lg text-fg-2">
          In the same run, {count.format(sent)} requests were sent against a limit of {count.format(limit)}:{" "}
          {count.format(served)} passed, and {count.format(limited)} got a 429.
        </p>
        <div className="mt-3">
          <FlowBar passed={served} limited={limited} failed={0} max={sent} />
        </div>
      </div>
      <p className="mt-6 text-base">
        <SourceLink path="docs/benchmarks/results.md">Method and full results</SourceLink>
      </p>
    </>
  );
}
