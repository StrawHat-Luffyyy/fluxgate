import { performance } from "node:perf_hooks";
import { Redis, type Command, type RedisOptions } from "ioredis";

export class RedisUnavailableError extends Error {
  constructor() {
    super("Redis is not answering");
    this.name = "RedisUnavailableError";
  }
}

type WriteableStream = Parameters<Redis["sendCommand"]>[1];

/** What ioredis itself sends to open a connection. */
const HANDSHAKE = new Set(["auth", "client", "info", "readonly", "select"]);

const MAX_RECONNECT_DELAY_MS = 2_000;
// A connection lost this soon after opening belongs to a Redis that accepts connections but
// cannot keep up. Requests would keep running into that, so each attempt waits longer.
const UNSTABLE_MS = 10_000;
const MIN_HOLD_MS = 1_000;
const MAX_HOLD_MS = 15_000;
// The most events that one turn of the event loop takes in on Windows. Elsewhere it is more.
// After a turn with this many there may be others waiting, and a reply among them.
const FULL_TURN = 128;

const eventsTakenIn = () => performance.nodeTiming.uvMetricsInfo.events;

/**
 * Stops waiting for a Redis that has stopped answering. ioredis fails at once when the
 * connection is refused, but on a connection that hangs every command waits for its own
 * timeout, one after another.
 *
 * The connection is the breaker. The first command to time out drops it, which fails every
 * other command in flight. Until a new connection has completed its handshake, commands are
 * refused without being sent, so no request pays to find out whether Redis is back. A new
 * connection also gets past a dead peer that would leave the old one waiting for minutes.
 *
 * Only a process that keeps up with its own work can tell that Redis is late. In a burst of
 * requests, replies wait to be read behind everything else that arrived. Dropping the
 * connection then would switch rate limiting off just when it is needed.
 */
export class BreakerRedis extends Redis {
  readonly #inFlight = new Set<Command>();
  readonly #timeoutMs: number;
  #readyAt = 0;
  #holdMs = 0;
  /** When this process was last seen to have more waiting than it could take in. */
  #behindAt = -Infinity;

  constructor(url: string, timeoutMs: number, options: RedisOptions = {}) {
    super(url, {
      ...options,
      enableOfflineQueue: false,
      // Whoever sent it has been told that it failed. Running it later could, for example,
      // write an outdated cache entry.
      autoResendUnfulfilledCommands: false,
      maxRetriesPerRequest: 1,
    });
    this.#timeoutMs = timeoutMs;
    this.options.retryStrategy = (times) => {
      // Attempts are counted from the last connection that worked.
      if (times === 1) {
        const unstable = Date.now() - this.#readyAt < UNSTABLE_MS;
        this.#holdMs = unstable ? Math.min(Math.max(this.#holdMs * 2, MIN_HOLD_MS), MAX_HOLD_MS) : 0;
      }
      return Math.max(Math.min(times * 100, MAX_RECONNECT_DELAY_MS), this.#holdMs);
    };
    this.on("ready", () => (this.#readyAt = Date.now()));
    this.on("close", () => {
      for (const command of this.#inFlight) command.reject(new RedisUnavailableError());
    });
  }

  override sendCommand(command: Command, stream?: WriteableStream) {
    // The status stays "ready" for a moment after the connection has been dropped.
    const usable = this.status === "ready" && !this.stream.destroyed;
    if (!usable && !HANDSHAKE.has(command.name)) {
      command.reject(new RedisUnavailableError());
      return command.promise;
    }
    const result = super.sendCommand(command, stream);
    this.#inFlight.add(command);
    const expire = () => {
      // After something has blocked the event loop, the reply may be here but not read yet.
      // Timers run before sockets are read, and setImmediate after.
      const before = eventsTakenIn();
      setImmediate(() => {
        if (!this.#inFlight.has(command) || this.stream.destroyed) return;
        const now = performance.now();
        if (eventsTakenIn() - before >= FULL_TURN) this.#behindAt = now;
        // Redis gets its full time from when this process has caught up.
        const remainingMs = this.#behindAt + this.#timeoutMs - now;
        if (remainingMs > 0) {
          timer = setTimeout(expire, remainingMs);
          return;
        }
        this.emit("trip");
        this.stream.destroy();
      });
    };
    let timer = setTimeout(expire, this.#timeoutMs);
    const settled = () => {
      clearTimeout(timer);
      this.#inFlight.delete(command);
    };
    command.promise.then(settled, settled);
    return result;
  }
}
