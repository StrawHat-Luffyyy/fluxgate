import { sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { createChildLogger } from "../lib/logger.js";

const log = createChildLogger("key-usage");

const FLUSH_INTERVAL_MS = 60_000;
const MAX_PENDING = 10_000;

let pending = new Map<string, number>();
let timer: NodeJS.Timeout | undefined;

/** Notes that a key was used just now. Costs no I/O: the time is written later, with others. */
export const recordKeyUse = (keyId: string, usedAt = Date.now()) => {
  // Past the limit a key has to wait for the next round, and is recorded a minute late.
  if (pending.size < MAX_PENDING || pending.has(keyId)) pending.set(keyId, usedAt);
};

/** Writes what has been noted. Also what tests call instead of waiting. */
export const flushKeyUsage = async () => {
  if (pending.size === 0) return;
  const batch = pending;
  pending = new Map();
  const rows = [...batch].map(([id, usedAt]) => ({ id, used_at: new Date(usedAt).toISOString() }));
  try {
    // Another instance may have seen the key later than this one did.
    await db.execute(sql`
      update api_keys set last_used_at = used.used_at
      from json_to_recordset(${JSON.stringify(rows)}::json) as used(id uuid, used_at timestamptz)
      where api_keys.id = used.id
        and (api_keys.last_used_at is null or api_keys.last_used_at < used.used_at)
    `);
  } catch (err) {
    log.warn({ err, keys: batch.size }, "Could not write when keys were last used, will retry");
    for (const [keyId, usedAt] of batch) if (!pending.has(keyId)) recordKeyUse(keyId, usedAt);
  }
};

export const startKeyUsageWriter = () => {
  timer = setInterval(() => void flushKeyUsage(), FLUSH_INTERVAL_MS);
  timer.unref();
};

export const stopKeyUsageWriter = async () => {
  clearInterval(timer);
  await flushKeyUsage();
};
