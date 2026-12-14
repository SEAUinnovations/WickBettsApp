import { fileURLToPath } from "node:url";
import { securityEvent, startPostqNode } from "./services/postqNode.js";
import { notifyAdmins } from "./utils/adminAlerts.js";
import { rekeySecrets } from "./lib/rekey.js";
import path from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { db, pool } from "./lib/db.js";
import app from "./app.js";
import { logger } from "./lib/logger.js";
import { assertAshheadConfig } from "./services/ashheads/config.js";

// Safety net: without these, an unhandled rejection or a thrown error outside
// an Express request handler either crashes the process with zero log output
// (uncaughtException) or gets silently swallowed forever (unhandledRejection),
// which is indistinguishable from the server just hanging. Log loudly so any
// future incident leaves a trace, then exit so Railway's restartPolicy
// (ON_FAILURE, up to 10 retries) can actually bring it back up.
process.on("uncaughtException", (err) => {
  logger.error({ err }, "Uncaught exception — exiting so Railway can restart the service");
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "Unhandled promise rejection — exiting so Railway can restart the service");
  process.exit(1);
});

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

// ASHHEADS: refuse to start with a malformed treasury / royalty / collection
// address or mint key, so mint payments can never go somewhere unexpected.
assertAshheadConfig();

// Resolve migrations folder relative to this compiled file so the path works
// in both development (dist/index.mjs) and production deployments.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(__dirname, "migrations");

// Run pending Drizzle migrations before accepting any traffic.
// The genesis migration (0000) is fully idempotent — all CREATE TYPE / CREATE TABLE
// statements use IF NOT EXISTS / DO ... EXCEPTION blocks, so it runs safely against
// databases that were provisioned with `drizzle-kit push` before migration files existed.
try {
  await migrate(db, { migrationsFolder });
  logger.info("Database migrations applied");
  // SEAU PostQ: register this server as a post-quantum node, handshake, heartbeat (needs POSTQ_API_KEY).
  void startPostqNode();
  // Move secrets off the Clerk-derived key once AUTOTRADE_ENCRYPTION_KEY is set (no-op otherwise).
  void rekeySecrets()
    .then((r) => {
      if (!r.ran || (!r.moved && !r.failed.length)) return;
      securityEvent(r.failed.length ? "warn" : "info", `Stored secrets moved to AUTOTRADE_ENCRYPTION_KEY: ${r.moved} moved, ${r.failed.length} failed`);
      logger.info({ moved: r.moved, failed: r.failed }, `[rekey] moved ${r.moved} secret(s) to AUTOTRADE_ENCRYPTION_KEY; ${r.failed.length} failed`);
      notifyAdmins({
        level: r.failed.length ? "warning" : "info",
        title: r.failed.length ? "Some secrets couldn't move to the new encryption key" : "Secrets moved to AUTOTRADE_ENCRYPTION_KEY",
        body: r.failed.length
          ? `${r.moved} moved; ${r.failed.length} failed (${r.failed.map((f) => `${f.table}.${f.column}`).join(", ")}). Those still use the Clerk-derived key: don't rotate CLERK_SECRET_KEY until they're reconnected.`
          : `${r.moved} stored secret(s) (broker logins, bot wallet, two-factor, Robinhood) now use AUTOTRADE_ENCRYPTION_KEY, so rotating CLERK_SECRET_KEY can't lock them. Keep AUTOTRADE_ENCRYPTION_KEY safe: losing it means reconnecting everything and restoring the wallet from its saved key.`,
        dedupeKey: `rekey:${r.moved}:${r.failed.length}`,
      });
    })
    .catch((err) => logger.warn({ err }, "[rekey] failed"));
} catch (err) {
  logger.error({ err }, "Failed to run database migrations");
  logger.warn("Continuing startup without applying migrations; some database-backed routes may be degraded");
}

const server = app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");
});

// Railway sends SIGTERM on every redeploy/stop. Without handling it, the
// process is killed while still holding open Postgres connections, which
// leak on the database side until Postgres's own keepalive eventually times
// them out — and with enough redeploys in a short window, that can push a
// shared/managed Postgres instance toward its connection limit, causing the
// *next* deploy's pool.connect() calls to hang waiting for a free slot.
// Closing cleanly here avoids piling that up.
function shutdown(signal: string) {
  logger.info({ signal }, "Received shutdown signal, closing server and DB pool");
  server.close(() => {
    pool
      .end()
      .catch((err) => logger.warn({ err }, "Error closing DB pool"))
      .finally(() => process.exit(0));
  });
  // Force-exit if graceful shutdown hangs for any reason.
  setTimeout(() => process.exit(1), 8_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
