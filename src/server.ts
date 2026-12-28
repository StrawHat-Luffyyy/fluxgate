import { serve, type ServerType } from "@hono/node-server";
import app from "./app.js";
import { env } from "./config/env.js";
import { closeDb } from "./db/index.js";
import { startProducer, stopProducer } from "./kafka/producer.js";
import { createChildLogger } from "./lib/logger.js";
import { closeOutboundConnections } from "./lib/ssrf.js";
import { captureException, initSentry } from "./monitoring/sentry.js";
import { startTracing, stopTracing } from "./monitoring/tracing.js";
import { closeWebhookQueue } from "./queue/webhookQueue.js";
import { startRequestLogWriter, stopRequestLogWriter } from "./telemetry/requestLogWriter.js";
import { startWebhookWorker } from "./queue/webhookWorker.js";
import { redis } from "./redis/client.js";
import { startInvalidationListener, stopInvalidationListener } from "./redis/invalidationListener.js";
import { markDraining } from "./services/health.service.js";
import { startKeyUsageWriter, stopKeyUsageWriter } from "./services/keyUsage.service.js";
import { startIncidentSweeper, stopIncidentSweeper } from "./services/incident.service.js";

const log = createChildLogger("server");

const SHUTDOWN_TIMEOUT_MS = 25_000;
const DRAIN_TIMEOUT_MS = 15_000;
// Gives a load balancer time to see the failing readiness probe before the
// listening socket closes.
const READINESS_DRAIN_MS = env.NODE_ENV === "production" ? 2_000 : 0;

initSentry();
await startTracing();
startProducer();
startRequestLogWriter();
startInvalidationListener();
startKeyUsageWriter();
startIncidentSweeper();
const worker = startWebhookWorker();

const server: ServerType = serve(
  {
    fetch: app.fetch,
    port: env.PORT,
    serverOptions: {
      keepAliveTimeout: env.KEEP_ALIVE_TIMEOUT_MS,
      // Longer, so that it cannot be what ends a connection kept for its next request.
      headersTimeout: env.KEEP_ALIVE_TIMEOUT_MS + 5_000,
    },
  },
  // Called once the port is open, with the address in use.
  ({ port }) => log.info({ port, production: env.NODE_ENV === "production" }, `FluxGate listening on port ${port}`),
);

const closeServer = () =>
  new Promise<void>((resolve, reject) => {
    // close() waits for in-flight responses. Idle keep-alive sockets would otherwise hold it
    // open until they time out, and more of them become idle as those responses finish.
    const closeIdle = setInterval(() => {
      if ("closeIdleConnections" in server) server.closeIdleConnections();
    }, 200);
    server.close((err) => {
      clearInterval(closeIdle);
      if (err) reject(err);
      else resolve();
    });
    // A long-lived stream must not use up the budget that flushing telemetry needs.
    setTimeout(() => {
      log.warn("Drain timed out, closing remaining connections");
      if ("closeAllConnections" in server) server.closeAllConnections();
    }, DRAIN_TIMEOUT_MS).unref();
  });

let shuttingDown = false;
const shutdown = async (reason: string, exitCode = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ reason }, "Shutting down: draining in-flight requests");

  const forceExit = setTimeout(() => {
    log.error("Shutdown timed out, exiting");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  try {
    markDraining();
    await new Promise((resolve) => setTimeout(resolve, READINESS_DRAIN_MS));

    // Order matters: stop taking requests first, because they are what produces
    // telemetry and webhook jobs, then close what those depend on.
    await closeServer();
    stopIncidentSweeper();
    await worker.close();
    await closeWebhookQueue();
    await stopProducer();
    await stopRequestLogWriter();
    await stopKeyUsageWriter();
    await closeOutboundConnections();
    await closeDb();
    stopInvalidationListener();
    await redis.quit().catch(() => redis.disconnect());
    await stopTracing();

    log.info("Shutdown complete");
    process.exit(exitCode);
  } catch (err) {
    log.error({ err }, "Error during shutdown");
    process.exit(1);
  }
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

// Nothing is known about the state of the process after one of these, so it ends, and the
// orchestrator starts another. In order, so that requests and telemetry are not lost with it.
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (err: unknown) => {
    log.fatal({ err, event }, "Unexpected error, shutting down");
    captureException(err, { event });
    void shutdown(event, 1);
  });
}
