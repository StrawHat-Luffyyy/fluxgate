# Security

## Report a problem

**Do not open a public issue.** [Report it privately on GitHub](https://github.com/StrawHat-Luffyyy/fluxgate/security/advisories/new). You need a GitHub account, and only the maintainers can see the report.

Say what you did, what happened, and which commit you ran. A request that shows the problem helps more than a description. Please test only against a deployment of your own: `pnpm demo` starts one.

This project has no service level for replies and no bug bounty.

## Supported versions

Only the newest commit on `main`, and the images its Release workflow published. Fixes are not carried back to older ones.

## How it protects itself

This is a summary. The code and tests it names are what counts.

**Tenants are kept apart.** Every query filters on the tenant of the API key or session, never on one from the request. `tests/integration/tenant-isolation.test.ts` tries to cross over.

**Who may do what.**

- API keys are random, stored as hashes and shown once. Without a database and a fresh cache, no key is accepted. A revoked key stops working within about 5 seconds on every instance. Only if the database is also failing, and the message that clears the caches is lost, can it take 60 seconds.
- A session is a row in the database, so ending it takes effect on the next request. Its cookie is `HttpOnly`, `Secure`, `SameSite=strict` and, in production, `__Host-`.
- Passwords are hashed with bcrypt. Invite and reset links work once, expire, and are stored as hashes. An admin never learns another person's password.
- Failed sign-ins are limited per address and per account, and unknown API keys per address. Those limits, and tenants' rate limits, need Redis, and **let requests through when it is down**. That is a decision: [ADR 0001](docs/adr/0001-rate-limiter-fails-open.md).

**Outgoing requests.** Tenants choose upstream and webhook addresses, so every such request goes through `src/lib/ssrf.ts`. It refuses private addresses when it connects, and never follows redirects. Outside the demo, production refuses to start with this turned off.

**Upstreams are not trusted.** They do not receive the API key or the dashboard session, and cannot set or clear that session.

**Secrets.** Webhook signing secrets are encrypted with AES-256-GCM, under a key that can be rotated. The gateway does not start in production with a development secret. Webhooks and internal alerts are signed with HMAC-SHA256 over a timestamp and the body.

**Traces.** Every change by an admin or user writes an audit event in the same transaction. Error reports carry the error, the tenant, the method and the URL, not headers or bodies.

**What is shipped.** Actions are pinned by commit, Python packages by hash, and packages are audited weekly. Images are scanned before they get a tag, run without root, and are published with an SBOM and build provenance. The provenance is not signed, so it is only as trustworthy as write access to the registry.

## What the operator has to do

The gateway speaks plain HTTP and trusts what is in front of it. [`docs/Runbook.md`](docs/Runbook.md) has a deployment that does the following:

- Terminate TLS in front of it, and publish nothing else.
- Set `TRUST_PROXY` only if that proxy replaces `X-Forwarded-For` and removes `traceparent`. Otherwise a client can choose the address it is throttled by.
- Block `/auth/signup` at the proxy if strangers should not create tenants.
- Keep `/metrics` and `/internal` off the internet, although both need a credential.

## Known limits

- Anyone who can sign up can learn whether an email address has an account.
- There is no second factor and no single sign-on.
- Redis and Kafka connections in the reference deployment are not encrypted. They stay on a network inside one host.
- No outside party has reviewed this project.
