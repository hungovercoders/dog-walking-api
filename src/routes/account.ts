import { Hono } from "hono";
import { eq, lt, sql } from "drizzle-orm";
import type { AppEnv } from "../env";
import { database, type Database } from "../db";
import {
  clients,
  closed_accounts,
  dogs,
  failed_events,
  outbox,
  series,
  walk_cancelled_events,
  walk_completed_events,
  walk_reopened_events,
  walk_rescheduled_events,
  walk_scheduled_events,
  walks,
} from "../db/schema";
import { nowIso, problem } from "../problem";

/** How long a closed account is remembered: longer than an event can wait in
 * the queue and its dead letter queue. */
export const REMEMBER_CLOSED_DAYS = 14;

/** Delete everything held for a walker, in one transaction, and note that they
 * left so that an event still in the queue is not kept (see recordHistory). */
export async function closeAccount(db: Database, walkerId: string, now: string): Promise<void> {
  await db.batch([
    db
      .insert(closed_accounts)
      .values({ walker_id: walkerId, closed_at: now })
      .onConflictDoUpdate({ target: closed_accounts.walker_id, set: { closed_at: now } }),
    db.delete(walk_scheduled_events).where(eq(walk_scheduled_events.walker_id, walkerId)),
    db.delete(walk_rescheduled_events).where(eq(walk_rescheduled_events.walker_id, walkerId)),
    db.delete(walk_completed_events).where(eq(walk_completed_events.walker_id, walkerId)),
    db.delete(walk_cancelled_events).where(eq(walk_cancelled_events.walker_id, walkerId)),
    db.delete(walk_reopened_events).where(eq(walk_reopened_events.walker_id, walkerId)),
    // These two hold whole envelopes, which name the walker in their data.
    db.delete(outbox).where(sql`json_extract(${outbox.envelope}, '$.data.walker_id') = ${walkerId}`),
    db.delete(failed_events).where(sql`json_extract(${failed_events.envelope}, '$.data.walker_id') = ${walkerId}`),
    db.delete(walks).where(eq(walks.walker_id, walkerId)),
    db.delete(series).where(eq(series.walker_id, walkerId)),
    db.delete(dogs).where(eq(dogs.walker_id, walkerId)),
    db.delete(clients).where(eq(clients.walker_id, walkerId)),
  ]);
}

/** Cron: drop events of closed accounts that failed on their way, and forget
 * the accounts nothing can still be on its way for. */
export async function forgetClosedAccounts(db: Database): Promise<void> {
  const closed = sql`SELECT ${closed_accounts.walker_id} FROM ${closed_accounts}
    WHERE ${closed_accounts.closed_at} >= json_extract(${failed_events.envelope}, '$.time')`;
  await db.delete(failed_events).where(sql`json_extract(${failed_events.envelope}, '$.data.walker_id') IN (${closed})`).run();
  const before = new Date(Date.now() - REMEMBER_CLOSED_DAYS * 86_400_000).toISOString();
  await db.delete(closed_accounts).where(lt(closed_accounts.closed_at, before)).run();
}

export const accountRoutes = new Hono<AppEnv>().delete("/", async (c) => {
  if (c.req.query("confirm") !== "delete_everything") {
    return problem(c, 400, "confirmation_required", "Add confirm=delete_everything to delete everything held for you.");
  }
  await closeAccount(database(c.env.DB), c.get("walkerId"), nowIso());
  return c.body(null, 204);
});
