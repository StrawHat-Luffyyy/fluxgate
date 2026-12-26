import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { env } from "../config/env.js";

const sha256 = (value: string) => createHash("sha256").update(value).digest();

const keyFrom = (material: string) => ({
  key: sha256(material),
  // Names the key in stored values. A hash of its own, so it says nothing about the key.
  id: sha256(`fluxgate-key-id:${material}`).toString("hex").slice(0, 8),
});

const current = keyFrom(env.SECRETS_ENCRYPTION_KEY);
const known = [current, ...env.SECRETS_ENCRYPTION_PREVIOUS_KEYS.map(keyFrom)];

/**
 * Webhook signing secrets must be recoverable to sign payloads, so they are
 * encrypted rather than hashed. Format: keyId.base64(iv | tag | ciphertext).
 */
export const encryptSecret = (plaintext: string): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", current.key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `${current.id}.${Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64")}`;
};

const open = (key: Buffer, encoded: string): string => {
  const raw = Buffer.from(encoded, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
};

export const decryptSecret = (stored: string): string => {
  const separator = stored.indexOf(".");
  if (separator !== -1) {
    const id = stored.slice(0, separator);
    const match = known.find((candidate) => candidate.id === id);
    if (!match) throw new Error(`Secret was encrypted with an unknown key (${id})`);
    return open(match.key, stored.slice(separator + 1));
  }

  // Written before values named their key, so try each one. A wrong key fails the tag.
  for (const { key } of known) {
    try {
      return open(key, stored);
    } catch {
      // Not this one.
    }
  }
  throw new Error("Secret could not be decrypted with any known key");
};

export const isCurrentlyEncrypted = (stored: string) => stored.startsWith(`${current.id}.`);
