import { beforeEach, expect, it, vi } from "vitest";

// Before env.ts is imported: this gateway has already moved to a new key.
vi.hoisted(() => {
  process.env.SECRETS_ENCRYPTION_KEY = "new-encryption-key-0123456789abcdef";
  process.env.SECRETS_ENCRYPTION_PREVIOUS_KEYS = "old-encryption-key-0123456789abcdef";
});

const { db } = await import("../../src/db/index.js");
const { reencryptSecrets } = await import("../../src/db/reencryptSecrets.js");
const { webhookEndpoints } = await import("../../src/db/schema.js");
const { decryptSecret, isCurrentlyEncrypted } = await import("../../src/lib/secretBox.js");
const { createTenant, resetState } = await import("./helpers.js");

beforeEach(resetState);

it("moves both secrets of an endpoint to the current key, and can be run again", async () => {
  const oldKeySecret = async (value: string) => {
    vi.resetModules();
    vi.stubEnv("SECRETS_ENCRYPTION_KEY", "old-encryption-key-0123456789abcdef");
    const old = await import("../../src/lib/secretBox.js");
    vi.unstubAllEnvs();
    return old.encryptSecret(value);
  };
  const { tenantId } = await createTenant();
  await db.insert(webhookEndpoints).values({
    tenantId,
    url: "https://example.com/hook",
    encryptedSecret: await oldKeySecret("whsec_current"),
    previousEncryptedSecret: await oldKeySecret("whsec_previous"),
  });

  expect(await reencryptSecrets()).toBe(2);
  const [row] = await db.select().from(webhookEndpoints);
  expect(isCurrentlyEncrypted(row.encryptedSecret)).toBe(true);
  expect(decryptSecret(row.encryptedSecret)).toBe("whsec_current");
  expect(decryptSecret(row.previousEncryptedSecret!)).toBe("whsec_previous");
  expect(await reencryptSecrets()).toBe(0);
});
