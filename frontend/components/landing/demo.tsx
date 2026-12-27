import { CopyButton } from "@/components/ui/secret-dialog";
import { REPOSITORY } from "./source-link";

const COMMANDS = `git clone ${REPOSITORY}.git\ncd ${REPOSITORY.split("/").at(-1)}\npnpm demo`;

/** Public, and only for this: the same as in the README. */
const OPENS = [
  { name: "Dashboard", at: "http://localhost:3001" },
  { name: "Gateway", at: "http://localhost:3000" },
  { name: "Grafana", at: "http://localhost:3002" },
  { name: "Prometheus", at: "http://localhost:9090" },
];

export function Demo() {
  return (
    <div className="mt-8 grid gap-6 lg:grid-cols-[3fr_2fr] lg:gap-10">
      <div className="min-w-0">
        <pre className="rounded-lg border border-line bg-sunken p-4 font-mono text-sm break-all whitespace-pre-wrap">
          <code>{COMMANDS}</code>
        </pre>
        <div className="mt-3 noscript:hidden">
          <CopyButton value={COMMANDS} label="Copy commands" />
        </div>
        <p className="mt-5 max-w-[65ch] text-base text-fg-2">
          The workspace starts with a week of generated history, so that the charts have something to show. A traffic
          generator then sends real requests through the real gateway. Every incident and webhook delivery you see
          came from those.
        </p>
      </div>
      <div className="min-w-0">
        <h3 className="text-lg font-semibold tracking-tight">What it opens, on your machine only</h3>
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-base">
          {OPENS.map(({ name, at }) => (
            <div key={name} className="col-span-2 grid grid-cols-subgrid">
              <dt className="text-fg-2">{name}</dt>
              <dd className="font-mono text-sm">{at}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-4 text-base text-fg-2">
          Sign in as <code className="font-mono text-sm break-all text-fg">admin@fluxgate-demo.example.com</code> with
          the password <code className="font-mono text-sm break-all text-fg">fluxgate-demo-password</code>.
        </p>
      </div>
    </div>
  );
}
