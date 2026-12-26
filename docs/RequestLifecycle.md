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
2. **Authentication** (`middleware/auth.ts`). The key is hashed and looked up in Redis, then Postgres. A cached key is trusted for 60 seconds, then checked again. An unknown key is remembered for 30 seconds, so repeating it costs no query, and after 100 failures in a minute an address gets 429. A key that worked in the last 24 hours is never counted, so a flood of bad keys cannot shut out real clients behind the same address. If neither store can answer, the request is refused.
3. **Telemetry** (`proxy/telemetry.ts`) wraps everything below, so refusals and failures are recorded as well. A request without a valid key has no tenant, so it is not recorded.
4. **Rate limit** (`middleware/rateLimiter.ts`). One Lua script call decides, using the tenant's own algorithm and limits. If Redis fails, the request continues with `X-RateLimit-Fallback: fail-open`.
5. **Routing** (`proxy/handler.ts`). The first path segment, `/users`, selects the tenant's route, from Redis and then Postgres. The rest of the path and the query string are added to that route's target, giving `<target>/42?full=1`.
6. **Forwarding.** The API key, the dashboard cookie and hop-by-hop headers are removed. `X-Upstream-Authorization` is sent as `Authorization`. The address is checked when the socket connects, and redirects are returned to the client, not followed.
7. **Response.** The body is streamed, not buffered. `Server` and `X-Powered-By` are removed, and so are hop-by-hop headers and anything that would set or clear the dashboard cookie. A compressed body arrives decompressed.
8. **After the body ends,** telemetry adds the record to both buffers and returns at once.

## Who is at fault

Status codes are chosen so that a tenant can tell whose problem it is:

| Status | Meaning | Upstream called? |
| --- | --- | --- |
| 401, 404, 429 | The request, the route setup or the limit | No |
| 499 | The client left before the answer. Seen only in logs and analytics, and not counted as an error | Usually |
| 502 | The upstream could not be reached, or its address is not allowed | Tried |
| 503 | The gateway's own database is unavailable | No |
| 504 | The upstream was too slow | Yes |
| Anything else | The upstream's own answer | Yes |

## What follows an anomaly

The consumer reads the event and scores it. If it is unusual, the consumer posts a signed alert to `/internal/alerts`. The gateway stores the anomaly and one delivery row per webhook endpoint in a single transaction, then queues the deliveries. The worker signs and sends each one, retries with backoff, and marks it dead after the last attempt.
