import { and, asc, eq, inArray, isNotNull, isNull, lt, gte } from "drizzle-orm";
import type { Database } from "../db";
import { failed_events, outbox } from "../db/schema";
import type { WalkEvent } from "./cloudevents";
import { recordHistory } from "./history";
import { STUCK_AFTER } from "./outbox";

/** Retries before the queue gives a message up; wrangler.jsonc's max_retries
 * for dog-walking-events must match. The first delivery is attempt 1. */
export const MAX_RETRIES = 10;
export const isDeadLetterQueue = (queue: string) => queue.endsWith("-dlq");
/** How long a published outbox row is kept, to look back at what was sent. */
export const KEEP_PUBLISHED_DAYS = 30;
/** Rows handled per run of the cron job; the rest wait for the next one. */
const PAGE = 50;

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500);

/** Keep an event that could not be written to the history, so that it can be
 * replayed. Called again for the same event, it keeps the newest reason. */
export async function recordFailure(db: Database, fallbackId: string, body: unknown, error: string | null) {
  const id = (body as { id?: unknown } | null)?.id;
  const failed_at = new Date().toISOString();
  await db
    .insert(failed_events)
    .values({ event_id: typeof id === "string" ? id : fallbackId, envelope: JSON.stringify(body ?? null), failed_at, error })
    .onConflictDoUpdate({ target: failed_events.event_id, set: { failed_at, ...(error === null ? {} : { error }) } })
    .run();
}

/** Queue consumer for walk events: each lands in the history tables, deduped on
 * the envelope id, so delivery can be at-least-once. On its last attempt an
 * event that still fails is kept in failed_events with the reason. */
export async function consumeEvents(db: Database, messages: readonly Message<unknown>[]) {
  for (const message of messages) {
    try {
      await recordHistory(db, message.body as WalkEvent);
      message.ack();
    } catch (err) {
      console.error(`history write failed (attempt ${message.attempts}):`, reason(err));
      if (message.attempts <= MAX_RETRIES) {
        message.retry();
        continue;
      }
      try {
        await recordFailure(db, message.id, message.body, reason(err));
        message.ack();
      } catch {
        // Not even that could be written: the dead letter queue has it next.
        message.retry();
      }
    }
  }
}

/** Queue consumer for the dead letter queue: what consumeEvents could not even
 * record as failed, because the database was down throughout. */
export async function consumeDeadLetters(db: Database, messages: readonly Message<unknown>[]) {
  for (const message of messages) {
    try {
      await recordFailure(db, message.id, message.body, null);
      message.ack();
    } catch (err) {
      console.error("dead letter not recorded, will retry:", reason(err));
      message.retry({ delaySeconds: 600 });
    }
  }
}

/** Write the failed events someone has asked to replay (`npm run
 * events:replay`) to the history. One that succeeds is forgotten; one that
 * fails again is alerted on again. Returns how many succeeded. */
export async function replayFailures(db: Database): Promise<number> {
  const requested = await db
    .select()
    .from(failed_events)
    .where(isNotNull(failed_events.replay_requested_at))
    .orderBy(asc(failed_events.failed_at))
    .limit(PAGE)
    .all();
  let replayed = 0;
  for (const row of requested) {
    try {
      await recordHistory(db, JSON.parse(row.envelope) as WalkEvent);
      await db.delete(failed_events).where(eq(failed_events.event_id, row.event_id)).run();
      replayed++;
    } catch (err) {
      await db
        .update(failed_events)
        .set({ error: reason(err), failed_at: new Date().toISOString(), replay_requested_at: null, alerted_at: null })
        .where(eq(failed_events.event_id, row.event_id))
        .run();
    }
  }
  return replayed;
}

/** Tell someone, once each, about failed events and stuck outbox rows. The
 * alert names event ids only, never anything about a client. An alert that
 * cannot be sent is tried again on the next run. */
export async function raiseAlerts(db: Database, webhookUrl: string | undefined, post: typeof fetch = fetch): Promise<number> {
  const failed = await db
    .select({ event_id: failed_events.event_id })
    .from(failed_events)
    .where(isNull(failed_events.alerted_at))
    .limit(PAGE)
    .all();
  const stuck = await db
    .select({ event_id: outbox.event_id })
    .from(outbox)
    .where(and(isNull(outbox.published_at), gte(outbox.attempts, STUCK_AFTER), isNull(outbox.alerted_at)))
    .limit(PAGE)
    .all();
  if (failed.length + stuck.length === 0) return 0;

  const ids = (rows: { event_id: string }[]) => rows.map((r) => r.event_id);
  const text = [
    "dog-walking-api: walk events need attention.",
    failed.length ? `Missing from the walk history: ${ids(failed).join(", ")}. Replay with \`npm run events:replay\`.` : "",
    stuck.length ? `Not yet published after ${STUCK_AFTER} attempts, still retrying: ${ids(stuck).join(", ")}.` : "",
  ]
    .filter(Boolean)
    .join("\n");
  console.error(text);
  if (!webhookUrl) {
    console.error("no alert sent: ALERT_WEBHOOK_URL is not set on this worker");
    return 0;
  }
  const res = await post(webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // Slack reads `text`, Discord reads `content`.
    body: JSON.stringify({ text, content: text.slice(0, 2000) }),
  });
  if (!res.ok) throw new Error(`the alert webhook answered ${res.status}`);

  const alerted_at = new Date().toISOString();
  if (failed.length) await db.update(failed_events).set({ alerted_at }).where(inArray(failed_events.event_id, ids(failed))).run();
  if (stuck.length) await db.update(outbox).set({ alerted_at }).where(inArray(outbox.event_id, ids(stuck))).run();
  return failed.length + stuck.length;
}

/** Drop outbox rows published more than KEEP_PUBLISHED_DAYS ago. A row that
 * was never published is never dropped. */
export async function pruneOutbox(db: Database): Promise<void> {
  const before = new Date(Date.now() - KEEP_PUBLISHED_DAYS * 86_400_000).toISOString();
  await db
    .delete(outbox)
    .where(and(isNotNull(outbox.published_at), lt(outbox.published_at, before)))
    .run();
}
