# Product

<!-- impeccable:product-schema 1 -->

Nobody was interviewed for this file. Every statement comes from `README.md`, `docs/IMPROVEMENT_PLAN.md` or the code, except the ones marked **(assumption)**, which are inferred and open to correction.

## Platform

web

## Users

- **Operator (admin).** Runs the APIs behind the gateway. Opens the dashboard when something looks wrong, or to check that nothing is. Creates routes and keys, sets the rate limit, acknowledges and resolves incidents, manages webhooks and the team.
- **Viewer.** Sees the same data and cannot change it. Enforced by the API, not only by the interface.
- **First-time admin.** Has just signed up, has no route, no key and no traffic, and needs one request to go through.

**(assumption)** Operators are developers who are comfortable with HTTP status codes, percentiles and `curl`. **(assumption)** An incident is as likely to be opened on a phone as at a desk, so every page must work at 360 px.

## Product Purpose

FluxGate sits in front of a tenant's upstream services and adds API key authentication, a rate limit, request analytics and anomaly alerts. The dashboard answers three questions, in this order: is it healthy, what broke, and what do I do about it?

It succeeds when an operator gets from the overview to one failing request in three clicks, and when a new workspace gets its first request through without reading any documentation.

## Positioning

Every number on screen is counted from real rows in the workspace's own request logs, and every incident says which measurement caused it, what is usual and how far from it the route went. When there is not enough data to say something, the interface says that instead.

## Operating Context

- The gateway handles a request in the order auth, telemetry, rate limit, proxy. So a request with a bad key is never in the logs, and one that was rate limited is, without having reached the upstream.
- Request logs are kept for 7 days, incidents and flagged requests for 90, webhook deliveries for 30 and the audit log for 365.
- Request logs are written in batches about once a second, and analytics are cached for 10 seconds. The dashboard is close to live, not live.
- Incidents arrive from a separate Python service through Kafka: three or four minutes after a route starts to fail, slow down or get more traffic than usual, and a few seconds after a single request far out of range. The page is called Anomalies.

## Capabilities and Constraints

- Three outcomes, used everywhere with these words: **passed** (answered, whatever the upstream said short of a 5xx), **limited** (stopped by a rate limit, the workspace's or the key's own) and **failed** (answered with a 5xx).
- The logs hold the first path segment (the route prefix), method, status, latency, sizes, key and time. They do not hold the full path, query, headers or bodies, so the interface must never suggest that it can show them.
- One rate limit per workspace, and optionally one per API key. The key's is checked first, and a request must pass both, so it can only be stricter. Each key has a bucket of its own.
- A rotated key stops at once or after a grace period. Until that ends it is **replaced**: it still works, and can be revoked but not rotated again. When a key was last used is about a minute behind, and unknown for use before FluxGate recorded it, so the words are "No use recorded" and never "Never used".
- The browser cannot call `/gateway` itself, because preflight requests get a 401. A first request has to come from a terminal or another client.
- The gateway sends no email. Invite and reset links are passed on by hand.
- **Undecided:** hosting, pricing, and what a "plan" includes. The `plan` column exists and nothing depends on it.

## Brand Commitments

- The name FluxGate, and the gate mark: two posts with a line of traffic passing between them.
- Geist, ink-coloured primary buttons, light and dark themes. Decided in Phase 4 of the plan: evolve, do not replace.

## Evidence on Hand

- `pnpm demo` runs the whole system with a seeded workspace. Its seven days of history are synthetic, and its live traffic, anomalies and webhook deliveries are real.
- Benchmarks with their method and caveats in `docs/benchmarks/`.
- Screenshots in `docs/screenshots/`.
- **There are no customers, testimonials, usage figures, uptime figures or certifications.** Nothing may imply that there are. The anomaly model has only seen synthetic data, and its accuracy on real traffic is unknown.

## Product Principles

1. **Say what is known.** Too little traffic, stale data and a failed load are answers, and none of them is "healthy".
2. **Name the next step.** A statement about a problem carries the link that leads to its evidence.
3. **Counts before rates.** Three failures out of four is not "75%" until there is enough traffic to mean it.
4. **A view is a link.** Anything an operator can filter to, they can send to a colleague.
5. **Never offer what the API would refuse.** A viewer sees why an action is missing, not a button that fails.

## Accessibility & Inclusion

- No serious or critical axe violations on any page, in either theme.
- Every action works from the keyboard. Status never relies on colour alone.
- Touch targets of at least 44 px on phones, and no sideways scrolling at 360 px.
- Reduced motion removes movement and keeps the changes of opacity and colour that carry meaning.
