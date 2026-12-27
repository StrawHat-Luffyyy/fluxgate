# ADR 0005: Incidents from window detectors, with the Isolation Forest as a supporting signal

Status: accepted. Supersedes [ADR 0003](0003-isolation-forest-with-range-guard.md).

## Context

ADR 0003 scored each request on its own. That has two costs, which we measured on labelled synthetic scenarios (`ai-service/evaluate.py`) before changing anything:

- It cannot see what is only visible in aggregate. It found none of the error spikes, traffic surges or credential stuffing.
- It tells everyone about everything. A forest trained to call 1% of traffic abnormal does so, and each flagged request was a webhook. Of the alerts, 0.7% belonged to an incident.

A person wants to hear that `/orders` started failing at 14:02 and stopped at 14:20, once each.

## Decision

**Window detectors decide.** Traffic is counted per tenant and route, in minutes of event time. Error rate, 401 and 403 from the upstream, latency and volume are each compared with the median and MAD of that route's own last hour. There is no model to train, and every alert can say what is usual and what was seen.

**A single request is reported only if it is out of proportion for its route**, and the range guard or the forest agrees. This is for bodies, and for latency on routes too quiet for a window. The forest never raises an alert alone. Its contamination is now 0.1%.

**The gateway groups alerts into incidents**, one per tenant, route and signal. A webhook is sent when one opens and when one ends. A partial unique index allows one unresolved incident for each key, so neither a second consumer nor a second gateway can open two. Reports carry the end of the window they are about, so a repeated or late one is recognised.

**State is in the consumer's memory and rebuilt by reading.** The windows need no store. A consumer that is given a partition reads the last three hours before the committed offset again, without alerting. It takes the time from the message before that offset. Keeping it in the metadata of the commit was simpler, but `confluent-kafka` 2.3 ends that text with a NUL, on which Redpanda closes the connection. Three hours are the hour of baseline plus the longest episode.

**The consumer says when an incident ends**, because it knows event time and lag. If a partition is silent it asks the broker whether anything is waiting, and only then closes minutes by the clock, so that an incident also ends when traffic stops altogether. If the consumer itself is gone, the gateway ends the incident after 30 minutes without a report, with the resolution `quiet`.

**The alert contract grows by optional fields**, so either side can be deployed first. Window alerts name the detector `range_guard`, because the old gateway accepts only two names, and use one `requestId` for the whole episode, because the old gateway deduplicates on it. `tests/fixtures/alerts.json` is checked from both languages.

## Alternatives

- *Windows in Redis or Postgres*: survives a restart without a replay, but adds a write per request or per batch to a store that the request path needs.
- *Windows in the gateway, in SQL over `request_logs`*: simple, but it is a scan per tenant and route each minute, on the database that authenticates requests.
- *A stream processor*: the right tool at a larger scale. Here it would be one more system to run for one job.

## Consequences

- `anomaly.detected` webhooks are gone. Receivers must handle `incident.opened` and `incident.resolved`. The `/anomalies` API still works, and lists the flagged requests only.
- A new route is silent for its first 15 minutes with traffic, because there is nothing to compare with.
- An episode is reported after three or four minutes out of range, so a spike of under three minutes is missed.
- Each minute is judged by itself, and one that is not flagged joins the baseline. On a route that often fails anyway, a rise that is clear over ten minutes but not in any single one is missed, and becomes usual. This is the largest known gap, see the held-out results in `ai-service/README.md`.
- A change that lasts two hours becomes the new normal, and its incident ends with `new_baseline`. Otherwise the route would stay blind.
- Requests rejected before a tenant is known have no telemetry, so guessing API keys at the gateway is not visible here. Credential stuffing means 401 and 403 from the upstream.
- After an outage of the consumer of more than 30 minutes, an incident that is still going on is reported as a new one.
- The replay is limited to 5 million messages for each partition. With more than about 460 messages a second, a restart begins with less than three hours, and above about 5,500 a second with less than the 15 minutes it needs, so it is silent for the rest of them.
- All thresholds were chosen on generated traffic. The results in `ai-service/README.md` are synthetic, and say nothing certain about real traffic.
- The forest's explanation (SHAP) costs about 40 ms, so it is computed only for alerts that are sent.
