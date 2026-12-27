import type { ApiKey } from "./types";

export type KeyState = "active" | "expired" | "revoked";

export const stateOf = (key: ApiKey): KeyState => {
  if (key.revokedAt) return "revoked";
  if (key.expiresAt && new Date(key.expiresAt).getTime() <= Date.now()) return "expired";
  return "active";
};
