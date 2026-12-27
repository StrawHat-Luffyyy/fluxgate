import { invalidationChannel } from "../config/env.js";
import { createChildLogger } from "../lib/logger.js";
import { cacheLookups } from "../monitoring/metrics.js";
import { redis } from "./client.js";

const log = createChildLogger("lookup-cache");

/**
 * How long an answer from Postgres is used before asking again, in every process and
 * whichever cache it came from. This is what makes a revoked key stop working everywhere
 * within 5 seconds: invalidation is faster, but can fail or get lost.
 */
const TRUSTED_MS = 4_000;
// An entry from further in the future was written by a clock that cannot be compared to ours.
const MAX_CLOCK_SKEW_MS = 500;

// With an older answer at hand, a request does not wait longer than this for Postgres.
const REFRESH_WAIT_MS = 500;
const REFRESH_RETRY_MS = 1_000;
// Without one it does, but not for ever. A connection can die without the query failing.
const LOAD_TIMEOUT_MS = 5_000;

// Left under the key of a row that has just changed. A lookup that read the row before the
// change can finish after it, and must not store what it read. The marker has to outlast
// every such lookup, so one that took too long does not store its answer either.
const CHANGED = "changed";
const CHANGED_TTL_MS = 15_000;
const MAX_STORABLE_LOAD_MS = 10_000;

const MAX_ENTRIES = 10_000;

interface Entry<T> {
  /** Null for something that does not exist. */
  value: T | null;
  /** When the lookup in Postgres began. */
  checkedAt: number;
}

interface Held<T> extends Entry<T> {
  trustedUntil: number;
}

export interface Found<T> {
  /** Whether the id has been looked up before, even if that answer is no longer usable. */
  known: boolean;
  entry?: Held<T>;
}

interface Flight<R> {
  result: Promise<R>;
  startedAt: number;
  /** Set when the row changes meanwhile. The answer still goes to those already waiting. */
  outdated: boolean;
}

/** Callers that arrive while the same work is running share its result. */
export class Flights<R> {
  readonly #running = new Map<string, Flight<R>>();

  run(id: string, work: (flight: Flight<R>) => Promise<R>): Flight<R> {
    const running = this.#running.get(id);
    if (running) {
      if (Date.now() - running.startedAt < LOAD_TIMEOUT_MS) return running;
      running.outdated = true;
    }
    const flight = { startedAt: Date.now(), outdated: false } as Flight<R>;
    this.#running.set(id, flight);
    flight.result = work(flight).finally(() => {
      if (this.#running.get(id) === flight) this.#running.delete(id);
    });
    return flight;
  }

  /** Later callers start again instead of joining. */
  abandon(id: string) {
    const flight = this.#running.get(id);
    if (!flight) return;
    flight.outdated = true;
    this.#running.delete(id);
  }
}

const within = async <R>(result: Promise<R>, ms: number): Promise<R> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      result,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Postgres did not answer in time")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const setBounded = <V>(map: Map<string, V>, id: string, value: V) => {
  map.delete(id);
  if (map.size >= MAX_ENTRIES) {
    const [oldest] = map.keys();
    map.delete(oldest);
  }
  map.set(id, value);
};

const caches: { prefix: string; forget: (id: string) => void; clear: () => void }[] = [];

export interface LookupCacheOptions<T> {
  name: string;
  /** Reads the row. Null means that there is none. */
  load: (id: string) => Promise<T | null>;
  /** How long Redis remembers an answer. */
  keepSeconds: number;
  /** How old an answer may be when Postgres cannot be asked. */
  maxStaleMs: number;
  /** For how long to remember that something does not exist. By default it is not. */
  missingForMs?: number;
}

/**
 * Rows that nearly every request needs, kept in this process, then in Redis, then read from
 * Postgres. Call `invalidate` after committing a change.
 */
export const lookupCache = <T>({ name, load, keepSeconds, maxStaleMs, missingForMs = 0 }: LookupCacheOptions<T>) => {
  const prefix = `fluxgate:cache:${name}:`;
  const held = new Map<string, Held<T>>();
  // Apart, because anyone can ask for things that do not exist, and must not be able to push
  // out the entries of real users.
  const missing = new Map<string, Held<T>>();
  const servedFrom = {
    process: cacheLookups.labels(name, "process"),
    redis: cacheLookups.labels(name, "redis"),
    postgres: cacheLookups.labels(name, "postgres"),
    stale: cacheLookups.labels(name, "stale"),
  };
  const reads = new Flights<Found<T>>();
  const loads = new Flights<T | null>();

  const forget = (id: string) => {
    held.delete(id);
    missing.delete(id);
    reads.abandon(id);
    loads.abandon(id);
  };
  caches.push({
    prefix,
    forget,
    clear: () => {
      held.clear();
      missing.clear();
    },
  });

  const hold = (id: string, { value, checkedAt }: Entry<T>): Held<T> => {
    const trustedForMs = value === null ? missingForMs : TRUSTED_MS;
    const entry = { value, checkedAt, trustedUntil: checkedAt + trustedForMs };
    if (value !== null) setBounded(held, id, entry);
    else {
      held.delete(id);
      if (missingForMs > 0) setBounded(missing, id, entry);
    }
    return entry;
  };

  const store = async (id: string, { value, checkedAt }: Entry<T>) => {
    if (Date.now() - checkedAt > MAX_STORABLE_LOAD_MS) return;
    const ttl = value === null ? Math.ceil(missingForMs / 1_000) : keepSeconds;
    try {
      await redis.setUnlessChanged(prefix + id, CHANGED, JSON.stringify({ value, checkedAt }), ttl);
    } catch (err) {
      log.debug({ err, cache: name }, "Cache write failed");
    }
  };

  const readShared = async (id: string, flight: Flight<Found<T>>): Promise<Found<T>> => {
    const own = held.get(id);
    let shared: Entry<T> | undefined;
    try {
      const raw = await redis.get(prefix + id);
      if (raw === CHANGED) {
        held.delete(id);
        return { known: true };
      }
      if (raw) shared = JSON.parse(raw) as Entry<T>;
    } catch (err) {
      log.debug({ err, cache: name }, "Cache read failed");
    }
    if (flight.outdated) return { known: true };
    if (!shared || (own && own.checkedAt >= shared.checkedAt)) return { known: Boolean(own), entry: own };
    return { known: true, entry: hold(id, shared) };
  };

  const isTrusted = (entry: Held<T>) =>
    Date.now() < entry.trustedUntil && entry.checkedAt - Date.now() < MAX_CLOCK_SKEW_MS;

  /** What is known without asking Postgres. */
  const peek = async (id: string): Promise<Found<T>> => {
    const own = held.get(id) ?? missing.get(id);
    if (own && isTrusted(own)) {
      servedFrom.process.inc();
      return { known: true, entry: own };
    }
    const found = await reads.run(id, (flight) => readShared(id, flight)).result;
    if (found.entry && isTrusted(found.entry)) {
      servedFrom.redis.inc();
      return found;
    }
    // That something did not exist a while ago says nothing about now.
    return found.entry?.value === null ? { known: false } : found;
  };

  /** Settles what `peek` found: from Postgres, unless the entry can still be trusted. */
  const resolve = async (id: string, { entry }: Found<T>): Promise<T | null> => {
    if (entry && isTrusted(entry)) return entry.value;

    const flight = loads.run(id, async (own) => {
      const checkedAt = Date.now();
      const value = await load(id);
      if (!own.outdated) {
        hold(id, { value, checkedAt });
        await store(id, { value, checkedAt });
      }
      return value;
    });
    const fallback = entry && Date.now() - entry.checkedAt < maxStaleMs ? entry : undefined;
    const waited = Date.now() - flight.startedAt;
    try {
      const value = await within(
        flight.result,
        Math.max(0, (fallback ? REFRESH_WAIT_MS : LOAD_TIMEOUT_MS) - waited),
      );
      servedFrom.postgres.inc();
      return value;
    } catch (err) {
      if (!fallback) throw err;
      servedFrom.stale.inc();
      if (!isTrusted(fallback)) {
        // Until the next try, so that not every request waits for the same outage.
        fallback.trustedUntil = Math.min(Date.now() + REFRESH_RETRY_MS, fallback.checkedAt + maxStaleMs);
        log.warn({ err, cache: name }, "Postgres did not answer, using an earlier answer");
      }
      return fallback.value;
    }
  };

  return {
    peek,
    resolve,
    get: async (id: string) => resolve(id, await peek(id)),

    /** Call after the change is committed. It takes effect here before this returns. */
    invalidate: async (...ids: string[]) => {
      ids.forEach(forget);
      const pipeline = redis.pipeline();
      for (const id of ids) {
        pipeline.set(prefix + id, CHANGED, "PX", CHANGED_TTL_MS);
        pipeline.publish(invalidationChannel, prefix + id);
      }
      try {
        const results = await pipeline.exec();
        const failed = results?.find(([err]) => err)?.[0];
        if (failed) throw failed;
      } catch (err) {
        log.warn({ err, cache: name }, `Invalidation failed. Other instances notice within ${TRUSTED_MS} ms`);
      }
      // A request may have read the old entry from Redis just before the marker replaced it.
      ids.forEach(forget);
    },
  };
};

/**
 * Handles a message from another instance. The channel is open to anything that can reach
 * this Redis, so a message can only ever make this process forget something and look it up.
 */
export const onInvalidation = (message: string) => {
  for (const { prefix, forget } of caches) {
    if (message.startsWith(prefix)) forget(message.slice(prefix.length));
  }
};

/** For tests, which start each case from nothing. */
export const clearLookupCaches = () => caches.forEach(({ clear }) => clear());
