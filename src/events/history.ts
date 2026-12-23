import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../db";
import {
  closed_accounts,
  walk_cancelled_events,
  walk_completed_events,
  walk_reopened_events,
  walk_rescheduled_events,
  walk_scheduled_events,
} from "../db/schema";
import { TYPES, type WalkEvent, type WalkReopenedData, type WalkRescheduledData } from "./cloudevents";

/** Land one envelope in the walk history (the walks data contract).
 *
 * Idempotent: every table is keyed on the envelope id and the insert is
 * OR IGNORE, so a redelivered or replayed envelope adds no second row. */
export async function recordHistory(db: Database, event: WalkEvent): Promise<void> {
  if (!event?.data) throw new Error("not a walk event");
  const table = await insertEvent(db, event);
  // The walker may have closed their account while the event was on its way.
  // Checked after the insert: closing deletes what is already there, so
  // whichever comes second, no row is left.
  await db
    .delete(table)
    .where(
      and(
        eq(table.event_id, event.id),
        sql`EXISTS (SELECT 1 FROM ${closed_accounts} WHERE ${closed_accounts.walker_id} = ${event.data.walker_id}
              AND ${closed_accounts.closed_at} >= ${event.time})`,
      ),
    )
    .run();
}

async function insertEvent(db: Database, event: WalkEvent) {
  const base = {
    event_id: event.id,
    event_type: event.type,
    event_source: event.source,
    event_time: event.time,
    walk_id: event.data.walk_id,
    walker_id: event.data.walker_id,
    scheduled_at: event.data.scheduled_at,
  };
  switch (event.type) {
    case TYPES.scheduled: {
      const d = event.data as Extract<WalkEvent, { type: string }>["data"] & {
        duration_minutes: number;
        dog_ids: string[];
      };
      await db
        .insert(walk_scheduled_events)
        .values({ ...base, duration_minutes: d.duration_minutes, dog_ids: JSON.stringify(d.dog_ids) })
        .onConflictDoNothing()
        .run();
      return walk_scheduled_events;
    }
    case TYPES.rescheduled: {
      const d = event.data as WalkRescheduledData;
      await db
        .insert(walk_rescheduled_events)
        .values({
          ...base,
          previous_scheduled_at: d.previous_scheduled_at,
          duration_minutes: d.duration_minutes,
          dog_ids: JSON.stringify(d.dog_ids),
        })
        .onConflictDoNothing()
        .run();
      return walk_rescheduled_events;
    }
    case TYPES.completed: {
      const d = event.data as {
        started_at?: string;
        completed_at: string;
        duration_minutes: number;
        dog_ids: string[];
      };
      await db
        .insert(walk_completed_events)
        .values({
          ...base,
          started_at: d.started_at ?? null,
          completed_at: d.completed_at,
          duration_minutes: d.duration_minutes,
          dog_ids: JSON.stringify(d.dog_ids),
        })
        .onConflictDoNothing()
        .run();
      return walk_completed_events;
    }
    case TYPES.cancelled: {
      const d = event.data as { cancelled_at: string; reason: string };
      await db
        .insert(walk_cancelled_events)
        .values({ ...base, cancelled_at: d.cancelled_at, reason: d.reason })
        .onConflictDoNothing()
        .run();
      return walk_cancelled_events;
    }
    case TYPES.reopened: {
      const d = event.data as WalkReopenedData;
      await db
        .insert(walk_reopened_events)
        .values({
          ...base,
          reopened_at: d.reopened_at,
          reversed_event_id: d.reversed_event_id,
          reversed_status: d.reversed_status,
        })
        .onConflictDoNothing()
        .run();
      return walk_reopened_events;
    }
    default:
      // Kept as a failed event rather than dropped: a newer version may know it.
      throw new Error(`unknown event type ${event?.type}`);
  }
}
