import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

// Bounded pool with real timeouts. Without these, a lost/blocked Postgres
// connection (e.g. after a stale connection lingers from a previous deploy,
// or Postgres briefly hiccups) makes `pool.connect()` / queries hang FOREVER
// with no error, no log line, and no crash — the process stays technically
// "alive" (so Railway's restart policy never kicks in) while every request
// queues up indefinitely and Railway's edge eventually 502s the caller. That
// silent-hang failure mode is exactly what took the API down repeatedly.
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // 20 connections (Postgres allows 500): the crypto exits (every 2 s), majors
  // (every minute), Futures, Prop and Options loops share this pool, and 10
  // ran out in bursts (Dec 10–11: "timeout exceeded when trying to connect").
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  statement_timeout: 15_000,
  query_timeout: 15_000,
  keepAlive: true,
});

// node-postgres requires an 'error' listener on the pool. If an idle client
// emits an error (dropped connection, Postgres restart, network blip) and
// nothing is listening, Node throws it as an uncaught exception and kills
// the whole process. Log it instead so a transient DB hiccup can't take the
// entire API down.
pool.on("error", (err) => {
  // eslint-disable-next-line no-console
  console.error("[db] Unexpected error on idle Postgres client", err);
});

export const db = drizzle(pool, { schema });

export * from "./schema";
