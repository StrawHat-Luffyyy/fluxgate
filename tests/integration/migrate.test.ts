import { execFile } from "node:child_process";
import { promisify } from "node:util";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";

// Its own database, because it needs one that no migration has run on.
const url = new URL(process.env.DATABASE_URL!);
const name = `${url.pathname.slice(1).replace(/_test$/, "")}_migrate_test`;
const adminUrl = new URL(url);
adminUrl.pathname = "/postgres";
url.pathname = `/${name}`;

const admin = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });

const runMigrations = () =>
  promisify(execFile)(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], {
    env: { ...process.env, DATABASE_URL: url.toString() },
  });

beforeAll(async () => {
  await admin.unsafe(`drop database if exists "${name}" with (force)`);
  await admin.unsafe(`create database "${name}"`);
}, 60_000);

afterAll(async () => {
  await admin.unsafe(`drop database if exists "${name}" with (force)`);
  await admin.end();
}, 60_000);

it("lets several deployments migrate the same database at once", async () => {
  const runs = await Promise.all([runMigrations(), runMigrations(), runMigrations()]);
  for (const { stdout } of runs) expect(stdout).toContain("Migrations applied");
}, 60_000);

it("gives up on a locked table instead of making traffic queue behind it", async () => {
  const db = postgres(url.toString(), { max: 1, onnotice: () => {} });
  try {
    await db.begin(async (tx) => {
      await tx`lock table drizzle.__drizzle_migrations in access exclusive mode`;
      await expect(runMigrations()).rejects.toMatchObject({
        stderr: expect.stringContaining("lock timeout"),
      });
    });
  } finally {
    await db.end();
  }
}, 60_000);
