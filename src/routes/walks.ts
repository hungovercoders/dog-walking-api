import { Hono, type Context } from "hono";
import { and, asc, desc, eq, getTableColumns, gte, isNull, lt, sql, type SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import type { AppEnv } from "../env";
import { database, type Database } from "../db";
import { dogs, walks } from "../db/schema";
import { nowIso, present, problem } from "../problem";
import { parseBody } from "../validate";
import { CHANNELS, TYPES, envelope } from "../events/cloudevents";
import { outboxRow, relayLater } from "../events/outbox";
import { LIMITS, notes, text } from "../limits";

const STATUSES = ["scheduled", "in_progress", "completed", "cancelled"] as const;
export const REASONS = ["client_request", "walker_unavailable", "bad_weather", "dog_unwell"] as const;

/** How long after a start, completion or cancellation it can be undone. */
const UNDO_MINUTES = 10;

/** The most walks one page can carry. */
const MAX_PAGE = 100;

const dateTime = z.iso.datetime({ offset: true, message: "must be an RFC 3339 date-time" });
export const dogIds = z
  .array(z.uuid("each dog_id must be a uuid"))
  .min(1, "dog_ids needs at least one dog")
  .max(LIMITS.dogs, `dog_ids can have at most ${LIMITS.dogs} dogs`);
export const duration = z
  .int("duration_minutes must be a whole number")
  .min(1, "duration_minutes must be at least 1")
  .max(LIMITS.duration, `duration_minutes must be at most ${LIMITS.duration}`);
export const reason = z.enum(REASONS, { message: `reason must be one of ${REASONS.join(", ")}` });
const completionNotes = text(LIMITS.notes);
export const NOT_YOUR_DOGS = "every dog_id must be one of your dogs, and not an archived one";

const ScheduleWalk = z.strictObject({
  scheduled_at: dateTime,
  duration_minutes: duration,
  dog_ids: dogIds,
  notes: notes.optional(),
});
const UpdateWalk = ScheduleWalk.partial().extend({ completion_notes: completionNotes.optional() });
const CompleteWalk = z.strictObject({ notes: notes.optional(), completion_notes: completionNotes.optional() });
const CancelWalk = z.strictObject({ reason });

type WalkRow = typeof walks.$inferSelect;

function toApi(row: WalkRow) {
  const { walker_id: _w, last_event_id: _e, client_ids: _c, occurrence_date: _o, changed_alone: _a, ...rest } = row;
  return present({ ...rest, dog_ids: JSON.parse(row.dog_ids) as string[] });
}

/** Normalise to UTC `Z` form so ordering and windows compare as instants. */
function utc(iso: string): string {
  return new Date(iso).toISOString();
}

/** The parts of a booking whose change is a WalkRescheduled event, as far as
 * `patch` gives them a value `row` does not already have; null when it does
 * not. The same dogs in another order are the same booking. */
export function movedBooking(
  row: Pick<WalkRow, "scheduled_at" | "duration_minutes" | "dog_ids">,
  patch: { scheduled_at?: string; duration_minutes?: number; dog_ids?: string[] },
): Partial<Pick<WalkRow, "scheduled_at" | "duration_minutes" | "dog_ids">> | null {
  const moved: Partial<Pick<WalkRow, "scheduled_at" | "duration_minutes" | "dog_ids">> = {};
  if (patch.scheduled_at !== undefined && utc(patch.scheduled_at) !== row.scheduled_at) {
    moved.scheduled_at = utc(patch.scheduled_at);
  }
  if (patch.duration_minutes !== undefined && patch.duration_minutes !== row.duration_minutes) {
    moved.duration_minutes = patch.duration_minutes;
  }
  if (patch.dog_ids !== undefined) {
    const before = new Set(JSON.parse(row.dog_ids) as string[]);
    const after = new Set(patch.dog_ids);
    if (after.size !== before.size || [...after].some((id) => !before.has(id))) {
      moved.dog_ids = JSON.stringify([...after]);
    }
  }
  return Object.keys(moved).length > 0 ? moved : null;
}

const dialect = new SQLiteSyncDialect();

/** Every id in the JSON array `idsJson` is an unarchived dog of `walkerId`: one bound
 * parameter however many dogs, checked inside the statement that writes the
 * walk, so a dog removed or archived meanwhile cannot be booked. */
export function ownsAllDogs(walkerId: string, idsJson: string): SQL {
  return sql`(SELECT count(*) FROM ${dogs} WHERE ${dogs.walker_id} = ${walkerId} AND ${dogs.archived_at} IS NULL
    AND ${dogs.dog_id} IN (SELECT value FROM json_each(${idsJson}))) = json_array_length(${idsJson})`;
}

/** The walk's client_ids for the dogs in `idsJson`, read in the statement that
 * writes them. A dog never moves between clients, so this stays right. */
export function clientsOf(idsJson: string): SQL<string> {
  return sql<string>`(SELECT json_group_array(DISTINCT ${dogs.client_id}) FROM ${dogs}
    WHERE ${dogs.dog_id} IN (SELECT value FROM json_each(${idsJson})))`;
}

/** The order of a list of walks: total, so a cursor names one place in it. */
const SORT = [walks.scheduled_at, walks.created_at, walks.walk_id] as const;
const Cursor = z.tuple([z.iso.datetime(), z.iso.datetime(), z.uuid()]);

function cursorAfter(row: WalkRow): string {
  return btoa(JSON.stringify([row.scheduled_at, row.created_at, row.walk_id]));
}

function readCursor(raw: string): z.output<typeof Cursor> | null {
  try {
    return Cursor.parse(JSON.parse(atob(raw)));
  } catch {
    return null;
  }
}

/** INSERT the walk only WHERE `condition` holds. The columns come from the
 * Drizzle table and the values from a full WalkRow, so a column added to the
 * schema fails to compile here rather than at runtime. */
function insertWalkWhere(row: WalkRow, condition: SQL) {
  const columns = getTableColumns(walks);
  const keys = Object.keys(columns) as (keyof WalkRow)[];
  return dialect.sqlToQuery(
    sql`INSERT INTO ${walks} (${sql.join(
      keys.map((k) => sql.identifier(columns[k].name)),
      sql`, `,
    )}) SELECT ${sql.join(
      keys.map((k) => (k === "client_ids" ? clientsOf(row.dog_ids) : sql`${row[k]}`)),
      sql`, `,
    )} WHERE ${condition}`,
  );
}

async function loadWalk(db: Database, walkerId: string, walkId: string) {
  return db
    .select()
    .from(walks)
    .where(and(eq(walks.walker_id, walkerId), eq(walks.walk_id, walkId)))
    .get();
}

function notFound(c: Context<AppEnv>) {
  return problem(c, 404, "walk_not_found", `No walk ${c.req.param("walk_id")}`);
}

/** Apply a change that has an event and commit its event in one D1 batch.
 *
 * The UPDATE is a compare-and-swap on everything the event reports about
 * the walk as it was read, so the event can never describe a stale walk,
 * and the outbox INSERT ... SELECT is keyed on last_event_id so only the
 * change that stuck commits an event. `condition` is anything else that
 * must hold for the change to be made. Returns the walk as it now stands,
 * or null when the walk changed since it was read or `condition` failed. */
async function transition(
  c: Context<AppEnv>,
  db: Database,
  row: WalkRow,
  changes: Partial<WalkRow>,
  channel: string,
  event: ReturnType<typeof envelope>,
  condition?: SQL,
): Promise<WalkRow | null> {
  const ob = outboxRow(channel, event);
  const update = db
    .update(walks)
    .set({
      ...changes,
      ...(changes.dog_ids === undefined ? {} : { client_ids: clientsOf(changes.dog_ids) }),
      last_event_id: event.id,
    })
    .where(
      and(
        eq(walks.walk_id, row.walk_id),
        eq(walks.status, row.status),
        eq(walks.scheduled_at, row.scheduled_at),
        eq(walks.duration_minutes, row.duration_minutes),
        eq(walks.dog_ids, row.dog_ids),
        row.started_at === null ? isNull(walks.started_at) : eq(walks.started_at, row.started_at),
        condition,
      ),
    )
    .toSQL();
  // Through the D1 binding: drizzle's batch cannot prepare a raw INSERT ... SELECT.
  const d1 = c.env.DB;
  await d1.batch([
    d1.prepare(update.sql).bind(...update.params),
    d1
      .prepare(
        "INSERT INTO outbox (event_id, channel, subject, envelope, created_at) " +
          "SELECT ?1, ?2, ?3, ?4, ?5 FROM walks WHERE walk_id = ?6 AND last_event_id = ?1",
      )
      .bind(ob.event_id, ob.channel, ob.subject, ob.envelope, ob.created_at, row.walk_id),
  ]);
  relayLater(c, db);
  const after = await loadWalk(db, row.walker_id, row.walk_id);
  return after && after.last_event_id === event.id ? after : null;
}

function alreadyClosed(c: Context<AppEnv>, status: string | undefined) {
  return problem(c, 409, "walk_already_closed", `A ${status ?? "closed"} walk cannot be changed.`);
}

/** Complete or cancel a walk. The event is built from the walk as read; if
 * it changed before the write (a start, a reschedule), re-read and rebuild
 * so the event matches the walk it closes. */
async function closeWalk(
  c: Context<AppEnv>,
  build: (row: WalkRow, now: string) => {
    changes: Partial<WalkRow>;
    channel: string;
    event: ReturnType<typeof envelope>;
  },
) {
  const db = database(c.env.DB);
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await loadWalk(db, c.get("walkerId"), c.req.param("walk_id") ?? "");
    if (!row) return notFound(c);
    if (row.status === "completed" || row.status === "cancelled") return alreadyClosed(c, row.status);
    const { changes, channel, event } = build(row, nowIso());
    const after = await transition(c, db, row, changes, channel, event);
    if (after) return c.json(toApi(after));
  }
  return problem(c, 409, "walk_changed", "The walk kept changing while it was being closed; try again.");
}

export const walkRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const db = database(c.env.DB);
    const conditions = [eq(walks.walker_id, c.get("walkerId"))];
    const from = c.req.query("scheduled_from");
    const to = c.req.query("scheduled_to");
    const status = c.req.query("status");
    if (from) {
      if (!dateTime.safeParse(from).success) return problem(c, 400, "invalid_walk", "scheduled_from must be a date-time");
      conditions.push(gte(walks.scheduled_at, utc(from)));
    }
    if (to) {
      if (!dateTime.safeParse(to).success) return problem(c, 400, "invalid_walk", "scheduled_to must be a date-time");
      conditions.push(lt(walks.scheduled_at, utc(to)));
    }
    if (status) {
      if (!(STATUSES as readonly string[]).includes(status)) {
        return problem(c, 400, "invalid_walk", `status must be one of ${STATUSES.join(", ")}`);
      }
      conditions.push(eq(walks.status, status));
    }
    const dogId = c.req.query("dog_id");
    if (dogId !== undefined) {
      if (!z.uuid().safeParse(dogId).success) return problem(c, 400, "invalid_walk", "dog_id must be a uuid");
      conditions.push(sql`EXISTS (SELECT 1 FROM json_each(${walks.dog_ids}) WHERE value = ${dogId})`);
    }
    const clientId = c.req.query("client_id");
    if (clientId !== undefined) {
      if (!z.uuid().safeParse(clientId).success) return problem(c, 400, "invalid_walk", "client_id must be a uuid");
      // As recorded when the walk was booked, or through a dog the client
      // still has, for a walk booked before that was recorded.
      conditions.push(sql`(EXISTS (SELECT 1 FROM json_each(${walks.client_ids}) WHERE value = ${clientId})
        OR EXISTS (SELECT 1 FROM json_each(${walks.dog_ids}) AS booked
                   JOIN ${dogs} ON ${dogs.dog_id} = booked.value WHERE ${dogs.client_id} = ${clientId}))`);
    }
    const order = c.req.query("order") ?? "soonest_first";
    if (order !== "soonest_first" && order !== "latest_first") {
      return problem(c, 400, "invalid_walk", "order must be soonest_first or latest_first");
    }
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? undefined : /^\d{1,3}$/.test(rawLimit) ? Number(rawLimit) : NaN;
    if (limit !== undefined && !(limit >= 1 && limit <= MAX_PAGE)) {
      return problem(c, 400, "invalid_walk", `limit must be a whole number from 1 to ${MAX_PAGE}`);
    }
    const rawCursor = c.req.query("cursor");
    if (rawCursor !== undefined) {
      const at = readCursor(rawCursor);
      if (!at) return problem(c, 400, "invalid_walk", "cursor must be the next_cursor of a previous page");
      const place = sql`(${sql.join(SORT.map((column) => sql`${column}`), sql`, `)})`;
      const after = sql`(${at[0]}, ${at[1]}, ${at[2]})`;
      conditions.push(order === "latest_first" ? sql`${place} < ${after}` : sql`${place} > ${after}`);
    }
    const direction = order === "latest_first" ? desc : asc;
    const query = db
      .select()
      .from(walks)
      .where(and(...conditions))
      .orderBy(...SORT.map((column) => direction(column)))
      .$dynamic();
    // One more than asked for, to know whether there is another page.
    const rows = await (limit === undefined ? query : query.limit(limit + 1)).all();
    const page = limit === undefined ? rows : rows.slice(0, limit);
    const last = page.at(-1);
    return c.json({
      walks: page.map(toApi),
      ...(rows.length > page.length && last ? { next_cursor: cursorAfter(last) } : {}),
    });
  })
  .post("/", async (c) => {
    const body = await parseBody(c, ScheduleWalk, "invalid_walk");
    if (!body.ok) return body.response;
    const db = database(c.env.DB);
    const walkerId = c.get("walkerId");
    const dogIds = [...new Set(body.value.dog_ids)];
    const now = nowIso();
    const row: WalkRow = {
      walk_id: crypto.randomUUID(),
      walker_id: walkerId,
      series_id: null,
      occurrence_date: null,
      changed_alone: 0,
      scheduled_at: utc(body.value.scheduled_at),
      duration_minutes: body.value.duration_minutes,
      dog_ids: JSON.stringify(dogIds),
      client_ids: null, // insertWalkWhere looks them up
      status: "scheduled",
      notes: body.value.notes || null,
      completion_notes: null,
      started_at: null,
      completed_at: null,
      cancelled_at: null,
      cancellation_reason: null,
      last_event_id: null,
      created_at: now,
    };
    const event = envelope(
      TYPES.scheduled,
      {
        walk_id: row.walk_id,
        walker_id: walkerId,
        scheduled_at: row.scheduled_at,
        duration_minutes: row.duration_minutes,
        dog_ids: dogIds,
      },
      now,
    );
    // The walk is inserted only if every dog is the walker's, checked in the
    // same statement; the outbox row only if the walk was.
    const ob = outboxRow(CHANNELS.scheduled, event);
    const insert = insertWalkWhere(row, ownsAllDogs(walkerId, row.dog_ids));
    const d1 = c.env.DB;
    const [inserted] = await d1.batch([
      d1.prepare(insert.sql).bind(...insert.params),
      d1
        .prepare(
          "INSERT INTO outbox (event_id, channel, subject, envelope, created_at) " +
            "SELECT ?1, ?2, ?3, ?4, ?5 FROM walks WHERE walk_id = ?3",
        )
        .bind(ob.event_id, ob.channel, ob.subject, ob.envelope, ob.created_at),
    ]);
    if (!inserted?.meta.changes) return problem(c, 400, "invalid_walk", NOT_YOUR_DOGS);
    relayLater(c, db);
    return c.json(toApi(row), 201);
  })
  .get("/:walk_id", async (c) => {
    const row = await loadWalk(database(c.env.DB), c.get("walkerId"), c.req.param("walk_id"));
    if (!row) return notFound(c);
    return c.json(toApi(row));
  })
  .patch("/:walk_id", async (c) => {
    const body = await parseBody(c, UpdateWalk, "invalid_walk");
    if (!body.ok) return body.response;
    const { completion_notes, ...booking } = body.value;
    const db = database(c.env.DB);
    const walkerId = c.get("walkerId");
    // Rebuilt from a fresh read when the walk changes before the write, so a
    // WalkRescheduled event always names the time the walk really moved from.
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await loadWalk(db, walkerId, c.req.param("walk_id"));
      if (!row) return notFound(c);
      const amendsBooking = Object.keys(booking).length > 0;
      if ((amendsBooking || completion_notes === undefined) && row.status !== "scheduled") {
        return problem(c, 409, "walk_not_scheduled", `The booking of a ${row.status} walk cannot be amended.`);
      }
      if (completion_notes !== undefined && row.status !== "completed") {
        return problem(c, 409, "walk_not_completed", "completion_notes can only be set once the walk is completed.");
      }

      const changes: Partial<WalkRow> = {};
      if (amendsBooking && row.series_id) changes.changed_alone = 1;
      if (completion_notes !== undefined) changes.completion_notes = completion_notes || null;
      if (booking.notes !== undefined) changes.notes = booking.notes || null;
      const moved = movedBooking(row, booking);
      if (moved) {
        const booked = { ...row, ...moved };
        const now = nowIso();
        const event = envelope(
          TYPES.rescheduled,
          {
            walk_id: row.walk_id,
            walker_id: walkerId,
            previous_scheduled_at: row.scheduled_at,
            scheduled_at: booked.scheduled_at,
            duration_minutes: booked.duration_minutes,
            dog_ids: JSON.parse(booked.dog_ids) as string[],
          },
          now,
        );
        const owned = moved.dog_ids === undefined ? undefined : ownsAllDogs(walkerId, moved.dog_ids);
        const after = await transition(c, db, row, { ...changes, ...moved }, CHANNELS.rescheduled, event, owned);
        if (after) return c.json(toApi(after));
        if (owned && !(await db.get<{ ok: number }>(sql`SELECT ${owned} AS ok`))?.ok) {
          return problem(c, 400, "invalid_walk", NOT_YOUR_DOGS);
        }
        continue;
      }

      // Guarded on the status, so a walk started or closed since it was read
      // is not amended. An empty patch still answers with the walk.
      const updated = await db
        .update(walks)
        .set(Object.keys(changes).length > 0 ? changes : { walk_id: row.walk_id })
        .where(and(eq(walks.walk_id, row.walk_id), eq(walks.status, row.status)))
        .returning()
        .get();
      if (updated) return c.json(toApi(updated));
    }
    return problem(c, 409, "walk_changed", "The walk kept changing while it was being updated; try again.");
  })
  .post("/:walk_id/start", async (c) => {
    const db = database(c.env.DB);
    const row = await loadWalk(db, c.get("walkerId"), c.req.param("walk_id"));
    if (!row) return notFound(c);
    if (row.status !== "scheduled") {
      return problem(c, 409, "walk_not_scheduled", `A ${row.status} walk cannot be started.`);
    }
    const changes = { status: "in_progress", started_at: nowIso() };
    const result = await db
      .update(walks)
      .set(changes)
      .where(and(eq(walks.walk_id, row.walk_id), eq(walks.status, "scheduled")))
      .returning()
      .get();
    if (!result) return problem(c, 409, "walk_not_scheduled", "The walk is no longer scheduled.");
    return c.json(toApi(result));
  })
  .post("/:walk_id/complete", async (c) => {
    const body = await parseBody(c, CompleteWalk, "invalid_walk", false);
    if (!body.ok) return body.response;
    return closeWalk(c, (row, now) => ({
      changes: {
        status: "completed",
        completed_at: now,
        // Deprecated: replaces the booking notes. Empty text leaves them alone.
        ...(body.value.notes ? { notes: body.value.notes } : {}),
        ...(body.value.completion_notes ? { completion_notes: body.value.completion_notes } : {}),
      },
      channel: CHANNELS.completed,
      event: envelope(
        TYPES.completed,
        {
          walk_id: row.walk_id,
          walker_id: row.walker_id,
          scheduled_at: row.scheduled_at,
          ...(row.started_at ? { started_at: row.started_at } : {}),
          completed_at: now,
          duration_minutes: row.duration_minutes,
          dog_ids: JSON.parse(row.dog_ids) as string[],
        },
        now,
      ),
    }));
  })
  .post("/:walk_id/cancel", async (c) => {
    const body = await parseBody(c, CancelWalk, "invalid_walk");
    if (!body.ok) return body.response;
    return closeWalk(c, (row, now) => ({
      changes: { status: "cancelled", cancelled_at: now, cancellation_reason: body.value.reason },
      channel: CHANNELS.cancelled,
      event: envelope(
        TYPES.cancelled,
        {
          walk_id: row.walk_id,
          walker_id: row.walker_id,
          scheduled_at: row.scheduled_at,
          cancelled_at: now,
          reason: body.value.reason,
        },
        now,
      ),
    }));
  })
  .post("/:walk_id/reopen", async (c) => {
    const db = database(c.env.DB);
    const walkerId = c.get("walkerId");
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await loadWalk(db, walkerId, c.req.param("walk_id"));
      if (!row) return notFound(c);
      const changedAt = { in_progress: row.started_at, completed: row.completed_at, cancelled: row.cancelled_at }[row.status];
      if (changedAt === undefined) {
        return problem(c, 409, "walk_not_reopenable", `There is nothing to undo on a ${row.status} walk.`);
      }
      const now = nowIso();
      const tooLate = !changedAt || Date.parse(now) - Date.parse(changedAt) > UNDO_MINUTES * 60_000;
      if (tooLate) return problem(c, 409, "undo_expired", `This can only be undone for ${UNDO_MINUTES} minutes.`);

      if (row.status !== "completed" && row.status !== "cancelled") {
        const updated = await db
          .update(walks)
          .set({ status: "scheduled", started_at: null })
          .where(and(eq(walks.walk_id, row.walk_id), eq(walks.status, row.status), eq(walks.started_at, changedAt)))
          .returning()
          .get();
        if (updated) return c.json(toApi(updated));
        continue;
      }

      // The event that closed the walk is the last one it had: nothing about a
      // closed walk that has an event can change.
      const reversed = row.last_event_id;
      if (!reversed) return problem(c, 409, "undo_expired", "This walk was closed too long ago to undo.");
      const event = envelope(
        TYPES.reopened,
        {
          walk_id: row.walk_id,
          walker_id: walkerId,
          scheduled_at: row.scheduled_at,
          reopened_at: now,
          reversed_event_id: reversed,
          reversed_status: row.status,
        },
        now,
      );
      const changes: Partial<WalkRow> = {
        status: row.started_at ? "in_progress" : "scheduled",
        completed_at: null,
        completion_notes: null,
        cancelled_at: null,
        cancellation_reason: null,
      };
      // Its dogs may have left the roster while it was closed.
      const bookable = ownsAllDogs(walkerId, row.dog_ids);
      const condition = and(eq(walks.last_event_id, reversed), bookable);
      const after = await transition(c, db, row, changes, CHANNELS.reopened, event, condition);
      if (after) return c.json(toApi(after));
      if (!(await db.get<{ ok: number }>(sql`SELECT ${bookable} AS ok`))?.ok) {
        return problem(c, 409, "dog_not_bookable", "A dog on this walk has since been archived or removed.");
      }
    }
    return problem(c, 409, "walk_changed", "The walk kept changing while it was being reopened; try again.");
  });
