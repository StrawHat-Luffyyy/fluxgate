// Shared by playwright.config.ts, which starts the gateway with these values, and the
// tests, which talk to that gateway and its database directly. All of it is local and
// made up for this suite; none of it protects anything.

// Every override in this file is for running beside another checkout.
export const GATEWAY_PORT = Number(process.env.UI_TEST_GATEWAY_PORT ?? 3005);
export const FRONTEND_PORT = Number(process.env.UI_TEST_FRONTEND_PORT ?? 3006);
export const GATEWAY_URL = `http://localhost:${GATEWAY_PORT}`;
export const FRONTEND_URL = `http://localhost:${FRONTEND_PORT}`;

/** The suite writes and deletes freely, so an override must still be local and disposable. */
const localTestDatabase = (url: string) => {
  const { hostname, pathname } = new URL(url);
  if (!["localhost", "127.0.0.1"].includes(hostname) || !pathname.endsWith("_test")) {
    throw new Error(`Refusing to run browser tests against ${hostname}${pathname}: it must be local and end in _test`);
  }
  return url;
};

export const DATABASE_URL = localTestDatabase(
  process.env.UI_TEST_DATABASE_URL ?? "postgresql://fluxgate:fluxgate@localhost:5432/fluxgate_ui_test",
);
export const REDIS_URL = process.env.UI_TEST_REDIS_URL ?? "redis://localhost:6379/1";
export const KAFKA_BROKER = process.env.UI_TEST_KAFKA_BROKER ?? "localhost:19092";
export const INTERNAL_ALERT_SECRET = "e2e-only-internal-alert-secret";
