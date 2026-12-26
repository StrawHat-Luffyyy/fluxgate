import { and, eq } from "drizzle-orm";
import { decryptSecret, encryptSecret, isCurrentlyEncrypted } from "../lib/secretBox.js";
import { closeDb, db } from "./index.js";
import { webhookEndpoints } from "./schema.js";

// Second step of rotating SECRETS_ENCRYPTION_KEY. First deploy with the new key there and
// the old one in SECRETS_ENCRYPTION_PREVIOUS_KEYS, then run this, then drop the old one.

const columns = ["encryptedSecret", "previousEncryptedSecret"] as const;

export const reencryptSecrets = async () => {
  let updated = 0;
  for (const row of await db.select().from(webhookEndpoints)) {
    for (const column of columns) {
      const stored = row[column];
      if (!stored || isCurrentlyEncrypted(stored)) continue;
      // Only if unchanged, so a rotation made meanwhile is not overwritten.
      const changed = await db
        .update(webhookEndpoints)
        .set({ [column]: encryptSecret(decryptSecret(stored)) })
        .where(and(eq(webhookEndpoints.id, row.id), eq(webhookEndpoints[column], stored)))
        .returning({ id: webhookEndpoints.id });
      updated += changed.length;
    }
  }
  return updated;
};

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  try {
    process.stdout.write(`Re-encrypted ${await reencryptSecrets()} secrets with the current key\n`);
  } finally {
    await closeDb();
  }
}
