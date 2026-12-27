import { ApiError, errorMessage } from "./api";
import type { ApiKey } from "./types";

/** "replaced" has a newer key in its place and still works, until expiresAt. */
export type KeyState = "active" | "replaced" | "expired" | "revoked";

export const stateOf = (key: ApiKey): KeyState => {
  if (key.revokedAt) return "revoked";
  if (key.expiresAt && Date.parse(key.expiresAt) <= Date.now()) return "expired";
  return key.replacedBy ? "replaced" : "active";
};

/** Whether the gateway accepts requests with a key in this state. */
export const isWorking = (state: KeyState) => state === "active" || state === "replaced";

/**
 * Keys that work first, and a replaced one right under the key that replaced it, since the two
 * have the same name. Within that, the order they came in, which is newest first.
 */
export const arrangeKeys = (keys: ApiKey[]) => {
  const position = new Map(keys.map((key, index) => [key.id, index]));
  const newest = (index: number): number => {
    const next = position.get(keys[index].replacedBy ?? "");
    return next === undefined ? index : newest(next);
  };
  return keys
    .map((key, index) => {
      const state = stateOf(key);
      return {
        key,
        state,
        replacement: keys[position.get(key.replacedBy ?? "") ?? -1] as ApiKey | undefined,
        /** The key that this one replaced, for as long as clients can still use it. */
        replaces: keys.find((old) => old.replacedBy === key.id && isWorking(stateOf(old))),
        rank: isWorking(state) ? newest(index) : keys.length,
        index,
      };
    })
    .sort((a, b) => a.rank - b.rank || a.index - b.index);
};

export type ArrangedKey = ReturnType<typeof arrangeKeys>[number];

/** Whether the key stops by itself within so many minutes. */
export const expiresWithin = (key: ApiKey, minutes: number) =>
  key.expiresAt !== null && Date.parse(key.expiresAt) <= Date.now() + minutes * 60_000;

/** Another admin can revoke or replace a key while a dialog about it is open. */
export const keyErrorMessage = (err: unknown) =>
  err instanceof ApiError && err.status === 404
    ? "This key was revoked or replaced in the meantime, or has expired. Close this to see its current state."
    : errorMessage(err);
