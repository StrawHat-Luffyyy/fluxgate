import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

const OLD = "old-encryption-key-0123456789abcdef";
const NEW = "new-encryption-key-0123456789abcdef";

/** The module as a gateway with these keys would load it. */
const secretBox = async (current: string, previous = "") => {
  vi.resetModules();
  vi.stubEnv("SECRETS_ENCRYPTION_KEY", current);
  vi.stubEnv("SECRETS_ENCRYPTION_PREVIOUS_KEYS", previous);
  return import("../../src/lib/secretBox.js");
};

/** What releases before key ids stored: base64(iv | tag | ciphertext). */
const encryptWithoutId = (material: string, plaintext: string) => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(material).digest(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
};

afterEach(() => vi.unstubAllEnvs());

describe("rotating SECRETS_ENCRYPTION_KEY", () => {
  it("reads secrets from the previous key and writes with the current one", async () => {
    const stored = (await secretBox(OLD)).encryptSecret("whsec_1");
    const { decryptSecret, encryptSecret, isCurrentlyEncrypted } = await secretBox(NEW, OLD);
    expect(decryptSecret(stored)).toBe("whsec_1");
    expect(isCurrentlyEncrypted(stored)).toBe(false);

    const moved = encryptSecret(decryptSecret(stored));
    expect(isCurrentlyEncrypted(moved)).toBe(true);
    expect((await secretBox(NEW)).decryptSecret(moved)).toBe("whsec_1");
  });

  it("reads secrets stored before keys had ids, under either key", async () => {
    const stored = encryptWithoutId(OLD, "whsec_1");
    expect((await secretBox(OLD)).decryptSecret(stored)).toBe("whsec_1");
    const { decryptSecret, isCurrentlyEncrypted } = await secretBox(NEW, OLD);
    expect(decryptSecret(stored)).toBe("whsec_1");
    expect(isCurrentlyEncrypted(stored)).toBe(false);
  });

  it("fails loudly, naming the key, once the previous key is gone", async () => {
    const stored = (await secretBox(OLD)).encryptSecret("whsec_1");
    const { decryptSecret } = await secretBox(NEW);
    expect(() => decryptSecret(stored)).toThrow(stored.split(".")[0]);
    expect(() => decryptSecret(encryptWithoutId(OLD, "whsec_1"))).toThrow("any known key");
  });

  it("does not reveal the key in its id", async () => {
    const [id] = (await secretBox(OLD)).encryptSecret("x").split(".");
    expect(createHash("sha256").update(OLD).digest("hex")).not.toContain(id);
  });
});
