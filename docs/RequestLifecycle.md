# Request lifecycle

What happens to `GET /gateway/users/42?full=1`, in order. The steps are wired in `src/routes/gateway.ts`.

```mermaid
flowchart TD
    A[Request] --> ID[Assign request id and trace id]
    ID --> Auth{Key valid?}
    Auth -->|no| E401[401]
    Auth -->|no, too many times| E429a[429 with Retry-After]
    Auth -->|cannot check| E503a[503 AUTH_UNAVAILABLE]
    Auth -->|yes| T[Telemetry starts timing]
    T --> RL{Within the limit?}
    RL -->|no| E429[429 with Retry-After]
    R -->|yes, but too many in progress| E429
    RL -->|Redis error| R
    RL -->|yes| R{Route for /users?}
    R -->|no| E404[404]
    R -->|cannot check| E503b[503 ROUTING_UNAVAILABLE]
    R -->|yes| F[Call the upstream through the SSRF guard]
    F -->|address not allowed, or unreachable| E502[502]
    F -->|too slow| E504[504]
    F -->|client hung up| E499[recorded as 499]
    F -->|response| S[Stream the response to the client]
    S --> Emit[Telemetry emits when the body ends]
    Emit --> Logs[(request_logs)]
    Emit --> Kafka[[Kafka]]
```

1. **Identity.** The gateway creates the request id. It never accepts one from the client, because anomalies are unique per request id.
2. **Authentication** (`middleware/auth.ts`). The key is hashed and looked up in this process, then Redis, then Postgres. An answer is used for 4 seconds from when Postgres gave it, then checked again. While Postgres cannot answer, one from the last 60 seconds still counts. An unknown key is remembered for 30 seconds, so repeating it costs no query, and after 100 failures in a minute an address gets 429. A key that worked in the last 24 hours is never counted, so a flood of bad keys cannot shut out real clients behind the same address. If neither store can answer, the request is refused.
3. **Telemetry** (`proxy/telemetry.ts`) wraps everything below, so refusals and failures are recorded as well. A request without a valid key has no tenant, so it is not recorded.
4. **Rate limit** (`middleware/rateLimiter.ts`). One Lua script call decides, using the tenant's own algorithm and limits. A key can have a limit of its own as well, which is checked first. If Redis fails, the request continues with `X-RateLimit-Fallback: fail-open`.
5. **Routing** (`proxy/handler.ts`). The first path segment, `/users`, selects the tenant's route, looked up like the key. The rest of the path and the query string are added to that route's target, giving `<target>/42?full=1`.
6. **Forwarding.** A tenant can have `MAX_CONCURRENT_REQUESTS_PER_TENANT` requests with its upstreams at once in each gateway process. More get 429 with `CONCURRENCY_LIMIT`, so that one slow upstream cannot use up what all tenants share. The API key, the dashboard cookie and hop-by-hop headers are removed. `X-Upstream-Authorization` is sent as `Authorization`. The address is checked when the socket connects, and redirects are returned to the client, not followed.
7. **Response.** The body is passed on byte for byte, still compressed if the upstream compressed it. It is streamed, unless it has a known length of at most 64 KB. A client that stops reading for `CLIENT_STALL_TIMEOUT_MS` is disconnected. `Server` and `X-Powered-By` are removed, and so are hop-by-hop headers and anything that would set or clear the dashboard cookie.
8. **After the body ends,** telemetry adds the record to both buffers and returns at once.

## How changes reach every instance

Keys, routes and limits are kept in each process, in Redis and in Postgres (`src/redis/lookupCache.ts`). A change is committed to Postgres first. Then the instance that made it:

1. forgets its own copy;
2. replaces the copy in Redis with a marker for 15 seconds. A lookup that read the old row before the change can finish after it, and the marker keeps it from storing what it read;
3. publishes a message, on which the other instances forget their copies.

Steps 2 and 3 only make it faster. If both are lost, every instance still asks Postgres again within 4 seconds.

## Who is at fault

Status codes are chosen so that a tenant can tell whose problem it is:

| Status | Meaning | Upstream called? |
| --- | --- | --- |
| 401, 404, 405, 429 | The request, the route setup or the limit | No |
| 499 | The client left before the answer. Seen only in logs and analytics, and not counted as an error | Usually |
| 502 | The upstream could not be reached, or its address is not allowed | Tried |
| 503 | The gateway's own database is unavailable | No |
| 504 | The upstream was too slow | Yes |
| Anything else | The upstream's own answer | Yes |

## What follows an anomaly

The consumer reads the event and adds it to its route's current minute. If that minute, or the request by itself, is unusual, the consumer posts a signed alert to `/internal/alerts`. The gateway adds it to the open incident for that route and signal, or opens one. Only opening and resolving an incident creates webhooks: one delivery row per endpoint, in the same transaction, queued after it. The worker signs and sends each one, retries with backoff, and marks it dead after the last attempt.
