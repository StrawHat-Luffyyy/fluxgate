# Gateway CPU profile under load

A 12 second profile of the gateway during the 50 virtual user stage of `pnpm bench`, taken once at commit f271784, with nothing else running. The profiler itself takes a little CPU, so read the shape and not exact percentages.

To reproduce (on Git Bash, with an absolute path to this repository):

```bash
PROF_OUT="$PWD/gateway.cpuprofile" PROF_START_MS=25000 PROF_LENGTH_MS=12000 NODE_OPTIONS="--import=file:///$PWD/scripts/cpu-profile-preload.mjs" BENCH_DURATION=15s pnpm bench
```

```bash
python scripts/summarize-cpu-profile.py gateway.cpuprofile
```

Self time by module, top entries:

| Share | Module |
| --- | --- |
| 8.8% | drizzle-orm |
| 6.2% | undici |
| 5.7% | idle |
| 4.6% | `writeUtf8String` (socket and log writes) |
| 4.3% | `writev` |
| 4.1% | Node `task_queues` |
| 4.0% | hono |
| 3.6% | native program time |
| 3.4% | Node's internal undici |
| 3.3% | the proxy handler |
| 2.9% | ioredis |
| 2.3% | kafkajs |
| 2.2% | `writeLatin1String` |
| 2.2% | `runMicrotasks` |
| 2.1% | @hono/node-server |
| 1.5% | garbage collector |

The largest single function is Drizzle's `is`, at 5.5%. All of it is spent turning batches of request logs into inserts, which takes 8.7% of the time in total. No entry dominates, so no single fix would change throughput much. Little idle time means that the one event loop is close to saturated.
