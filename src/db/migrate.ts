import { fileURLToPath } from "node:url";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import "dotenv/config";

// Run with `pnpm db:migrate`, or `node dist/db/migrate.js` inside the image.
const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(here, "../../drizzle");

// Reads DATABASE_URL directly: migrating needs no application secrets.
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

const client = postgres(databaseUrl, { max: 1, onnotice: () => {} });
try {
  // Two deployments at once would both apply the same migration, and one would fail. The
  // number only has to be the same everywhere. The lock ends with the connection.
  await client`select pg_advisory_lock(726174653)`;
  // The previous version is still serving. An ALTER TABLE that waits behind a long query
  // makes every later query on that table wait too, so give up instead. All pending
  // migrations are one transaction, so nothing is left half done and it is safe to rerun.
  await client`set lock_timeout = '10s'`;
  await migrate(drizzle(client), { migrationsFolder });
} finally {
  await client.end();
}

process.stdout.write("Migrations applied\n");
