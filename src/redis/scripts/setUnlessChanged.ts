/**
 * Stores what a lookup read from Postgres, unless the row has been changed since the lookup
 * began. A change leaves a marker under the key, see lookupCache.ts.
 *
 * KEYS[1] = cache key
 * ARGV[1] = the marker
 * ARGV[2] = value to store
 * ARGV[3] = time to live (seconds), or 0 to delete the key because there is no such row
 *
 * Returns 1 if it was stored, 0 if the marker was there.
 */
export const setUnlessChangedLua = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return 0
  end
  if ARGV[3] == '0' then
    redis.call('DEL', KEYS[1])
  else
    redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
  end
  return 1
`;
