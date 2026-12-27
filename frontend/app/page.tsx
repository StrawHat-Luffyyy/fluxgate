import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Logo } from "@/components/logo";
import { Benchmark } from "@/components/landing/benchmark";
import { Demo } from "@/components/landing/demo";
import { ExampleFlow } from "@/components/landing/example-flow";
import { EXAMPLE_HOUR, EXAMPLE_INCIDENTS, exampleTime } from "@/components/landing/example-hour";
import { RequestPath } from "@/components/landing/request-path";
import { Screenshot } from "@/components/landing/screenshot";
import { SignedInRedirect } from "@/components/landing/signed-in-redirect";
import { REPOSITORY, SourceLink } from "@/components/landing/source-link";
import { ButtonLink } from "@/components/ui/button";
import { DETECTION } from "@/lib/landing-figures";

const HEADLINE = "API keys, rate limits and request analytics for the services you already run";
const SUMMARY =
  "FluxGate is a multi-tenant API gateway. Point a route at your service, create a key, and see which requests passed, were limited or failed.";

export const metadata: Metadata = {
  title: { absolute: `FluxGate: ${HEADLINE}` },
  description: SUMMARY,
  openGraph: { type: "website", siteName: "FluxGate", title: HEADLINE, description: SUMMARY },
};

const percent = (share: number) => `${Number((share * 100).toFixed(1))}%`;

const PARTS = [
  {
    name: "Separate workspaces",
    text: "Each has its own routes, keys, limit and team. The tests try to reach one from another, and fail if they can.",
    proof: { path: "tests/integration/tenant-isolation.test.ts", label: "Isolation tests" },
  },
  {
    name: "Signed webhooks",
    text: "One when an incident opens and one when it ends. A delivery that fails is tried again, and stays in the log.",
    proof: { path: "tests/integration/webhooks.test.ts", label: "Webhook tests" },
  },
  {
    name: "Roles and an activity log",
    text: "Admins make changes and viewers look. Each change is recorded with who made it.",
    proof: { path: "tests/integration/audit.test.ts", label: "Activity log tests" },
  },
  {
    name: "Metrics for the operator",
    text: "Prometheus metrics, alert rules, a Grafana dashboard and a runbook.",
    proof: { path: "docs/Runbook.md", label: "Runbook" },
  },
];

const LIMITS = [
  "Incident detection has never seen real traffic.",
  "One gateway process uses one core. Running several is supported, and has not been load tested.",
  "It sends no email. An admin passes on invite and password reset links.",
  "WebSocket connections are not proxied.",
  "A web page cannot call the gateway directly, because the browser's preflight request gets a 401.",
];

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-6 border-t border-line py-12 sm:py-16">
      <h2 id={`${id}-title`} className="max-w-3xl text-2xl font-semibold tracking-tight text-balance sm:text-3xl">
        {title}
      </h2>
      {children}
    </section>
  );
}

function ExampleTable() {
  const cell = "py-1.5 pr-3 sm:pr-6 text-right";
  return (
    <details className="mt-2">
      <summary className="inline-flex min-h-6 items-center text-sm text-fg-2 underline decoration-line-strong decoration-1 hover:decoration-fg touch:min-h-11">
        The example as a table
      </summary>
      <table className="mt-2 text-sm tabular-nums">
        <caption className="sr-only">Example figures for one made-up hour, every five minutes</caption>
        <thead className="text-xs text-fg-3">
          <tr>
            <th scope="col" className="py-1.5 pr-3 sm:pr-6 text-left font-medium">Time</th>
            {["Passed", "Limited", "Failed", "Incidents"].map((name) => (
              <th key={name} scope="col" className={`${cell} font-medium`}>{name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {EXAMPLE_HOUR.map(({ time, passed, limited, failed }) => (
            <tr key={time}>
              <th scope="row" className="py-1.5 pr-3 sm:pr-6 text-left font-normal">{exampleTime(time)}</th>
              <td className={cell}>{passed}</td>
              <td className={cell}>{limited}</td>
              <td className={cell}>{failed}</td>
              <td className={cell}>{EXAMPLE_INCIDENTS.find((incident) => incident.time === time)?.count ?? 0}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

export default function LandingPage() {
  return (
    <div className="mx-auto max-w-6xl px-4 sm:px-6">
      <SignedInRedirect />
      <header className="flex min-h-16 items-center justify-between gap-4">
        <Logo className="text-lg" />
        <nav aria-label="Main" className="flex items-center gap-2">
          <ButtonLink variant="ghost" href={REPOSITORY}>Source code</ButtonLink>
          <ButtonLink href="/login">Sign in</ButtonLink>
        </nav>
      </header>

      <main>
        <div className="pt-8 pb-12 sm:pt-12 sm:pb-16">
          <h1 className="max-w-4xl text-3xl font-semibold tracking-tight text-balance sm:text-5xl">{HEADLINE}</h1>
          <p className="mt-4 max-w-[60ch] text-lg text-fg-2">{SUMMARY}</p>
          <div className="mt-6 flex flex-wrap gap-2">
            <ButtonLink variant="primary" size="lg" href="/signup">Create a workspace</ButtonLink>
            <ButtonLink size="lg" href="#demo">Run the demo</ButtonLink>
          </div>
          <figure className="mt-8 sm:mt-10">
            <Screenshot
              name="overview"
              priority
              alt="The Overview page of the dashboard: an incident that is still open, and a sentence about the last minutes of traffic, each with a link to the requests behind it. Below is a chart of the requests that passed, were limited and failed."
            />
            <figcaption className="mt-2 text-sm text-fg-3">
              The dashboard, showing the demo workspace. Its traffic is generated.
            </figcaption>
          </figure>
        </div>

        <Section id="path" title="What happens to a request">
          <RequestPath />
        </Section>

        <Section id="outcomes" title="Each recorded request passed, was limited or failed">
          <p className="mt-3 max-w-[70ch] text-lg text-fg-2">
            The dashboard draws all three on one scale: what passed above the line, and what was turned away or broke
            below it. An upright post marks an incident. Choose a time to read its figures.
          </p>
          <figure className="mt-6 rounded-lg border border-line bg-surface p-4" data-testid="example">
            <figcaption className="mb-3 text-sm text-fg-2">
              An example with made-up figures: a service breaks at 14:20, and a client goes over the limit at 14:45.
            </figcaption>
            <ExampleFlow />
            <ExampleTable />
          </figure>
          <p className="mt-6 max-w-[70ch] text-lg text-fg-2" data-testid="detection">
            Incidents come from comparing a route with its own last hour. On synthetic traffic, the only kind it has
            been tested with, this found {percent(DETECTION.recall)} of incidents but only{" "}
            {percent(DETECTION.errorSpikeRecall)} of error spikes, because it misses rises on routes that often fail
            anyway.
          </p>
          <p className="mt-2 text-base">
            <SourceLink path="ai-service/README.md">How detection was tested</SourceLink>
          </p>
        </Section>

        <Section id="requests" title="From “some requests are failing” to the request">
          <div className="mt-3 max-w-[70ch] space-y-3 text-lg text-fg-2">
            <p>
              The overview links to the requests that failed. Open one to see its status, latency, sizes and key, and
              the other requests around it.
            </p>
            <p>Filters are part of the address, so you can send a colleague exactly what you are looking at.</p>
          </div>
          <figure className="mt-6">
            <Screenshot
              name="request"
              alt="The Requests page of the dashboard, filtered to failed requests, with the details of one of them open."
            />
          </figure>
        </Section>

        <Section id="cost" title="What the gateway costs">
          <Benchmark />
        </Section>

        <Section id="parts" title="What else it does, and what it does not">
          <div className="mt-8 grid gap-10 lg:grid-cols-[3fr_2fr] lg:gap-16">
            <dl className="grid content-start gap-x-8 gap-y-6 sm:grid-cols-2">
              {PARTS.map(({ name, text, proof }) => (
                <div key={name}>
                  <dt className="text-lg font-semibold tracking-tight">{name}</dt>
                  <dd className="mt-1 text-base text-fg-2">
                    <p>{text}</p>
                    <p className="mt-1 text-sm">
                      <SourceLink path={proof.path}>{proof.label}</SourceLink>
                    </p>
                  </dd>
                </div>
              ))}
            </dl>
            <div>
              <h3 className="text-lg font-semibold tracking-tight">Know before you use it</h3>
              <ul className="mt-2 list-disc space-y-2 pl-5 text-base text-fg-2 marker:text-fg-3">
                {LIMITS.map((limit) => (
                  <li key={limit}>{limit}</li>
                ))}
              </ul>
              <p className="mt-3 text-sm">
                <SourceLink path="README.md#known-limitations">All known limitations</SourceLink>
              </p>
            </div>
          </div>
        </Section>

        <Section id="demo" title="Run all of it with one command">
          <p className="mt-3 max-w-[70ch] text-lg text-fg-2">
            You need Docker and pnpm. The first run also builds the images.
          </p>
          <Demo />
        </Section>
      </main>

      <footer className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t border-line py-6 text-sm">
        <Logo />
        <nav aria-label="Footer" className="flex flex-wrap gap-x-6">
          <SourceLink path="README.md">README</SourceLink>
          <SourceLink path="docs/openapi.json">API description</SourceLink>
          <SourceLink path="docs/Runbook.md#deploy">Deploying it</SourceLink>
        </nav>
      </footer>
    </div>
  );
}
