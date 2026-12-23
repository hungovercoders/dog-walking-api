import { Hono, type Context } from "hono";
import { and, asc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import type { AppEnv } from "../env";
import { addDays, dateAt, instant, isTimeZone, weekdayOf, WEEKDAYS, type Weekday } from "../calendar";
import { database, type Database } from "../db";
import { series, walks } from "../db/schema";
import { CHANNELS, TYPES, envelope } from "../events/cloudevents";
import { outboxRow, relayLater } from "../events/outbox";
import { notes } from "../limits";
import { nowIso, present, problem } from "../problem";
import { endsAt, followers, horizon, missingWalks, pausesUntil, scheduledBetween, withPause, type Pattern, type Pause } from "../series";
import { parseBody } from "../validate";
import { clientsOf, dogIds, duration, NOT_YOUR_DOGS, ownsAllDogs, reason } from "./walks";

type SeriesRow = typeof series.$inferSelect;
type Reason = z.output<typeof reason>;

const MAX_PAUSES = 20;
/** How many series one cron run tops up: each is a few statements, and D1
 * limits how many one invocation can run. The next run takes the rest. */
const TOP_UPS = 5;

const date = z.iso
  .date("must be a date (YYYY-MM-DD)")
  .refine((d) => d >= "2000-01-01" && d <= "2199-12-31", "must be a date in the years 2000 to 2199");
const weekdays = z
  .array(z.enum(WEEKDAYS, { message: `each weekday must be one of ${WEEKDAYS.join(", ")}` }))
  .min(1, "weekdays needs at least one day")
  .refine((days) => new Set(days).size === days.length, "weekdays must not repeat");
const startTime = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, "start_time must be a time from 00:00 to 23:59");

const CreateSeries = z
  .strictObject({
    weekdays,
    start_time: startTime,
    time_zone: z.string().max(64).refine(isTimeZone, "time_zone must be an IANA time zone, such as Europe/London"),
    duration_minutes: duration,
    dog_ids: dogIds,
    notes: notes.optional(),
    start_date: date,
    end_date: date.optional(),
  })
  .refine((s) => s.end_date === undefined || s.end_date >= s.start_date, "end_date must not be before start_date");
const UpdateSeries = z.strictObject({
  from: date,
  weekdays: weekdays.optional(),
  start_time: startTime.optional(),
  duration_minutes: duration.optional(),
  dog_ids: dogIds.optional(),
  notes: notes.optional(),
  end_date: z.union([z.literal(""), date]).optional(),
  reason: reason.default("client_request"),
});
const EndSeries = z.strictObject({ from: date, reason });
const PauseSeries = z.strictObject({ from: date, to: date, reason }).refine((p) => p.to >= p.from, "to must not be before from");
const ResumeSeries = z.strictObject({ from: date });

function pattern(row: SeriesRow): Pattern {
  return { ...row, weekdays: JSON.parse(row.weekdays) as Weekday[], pauses: JSON.parse(row.pauses) as Pause[] };
}

/** The days in the order of the week, however they were sent. */
function inOrder(days: readonly Weekday[]): string {
  return JSON.stringify(WEEKDAYS.filter((day) => days.includes(day)));
}

function toApi(row: SeriesRow, now: string) {
  const { walker_id: _w, made_through: _m, ends_at: _e, revision: _r, ...rest } = row;
  const { weekdays, pauses } = pattern(row);
  const today = dateAt(now, row.time_zone);
  return present({ ...rest, weekdays, pauses: pauses.filter((p) => p.to >= today), dog_ids: JSON.parse(row.dog_ids) as string[] });
}

function notFound(c: Context<AppEnv>) {
  return problem(c, 404, "series_not_found", `No series ${c.req.param("series_id")}`);
}

const dialect = new SQLiteSyncDialect();

/** One change to a series and what it does to its walks. */
type Change = {
  /** The series as it is to be. */
  row: SeriesRow;
  /** Days to make a walk for. */
  make: { occurrence_date: string; scheduled_at: string }[];
  /** Scheduled walks that take the series' new values. */
  follow?: { walk_id: string; previous_scheduled_at: string; scheduled_at: string; moved: boolean }[];
  /** Scheduled walks to cancel, and why. */
  cancel?: { walks: { walk_id: string; scheduled_at: string }[]; reason: Reason };
};

/** Write a change to a series, its walks and their events in one D1 batch.
 *
 * `previous` is the revision the change was worked out from, null for a new
 * series: if another change got in first nothing is written, and false is
 * returned. A single walk that changed since it was read, because it was started
 * or moved, is left as it is and has no event. The walks and events go in as one
 * JSON parameter each, so the number of statements does not grow with them. */
async function write(d1: D1Database, { row, make, follow = [], cancel }: Change, previous: string | null, now: string, dogsChanged: boolean) {
  const dogs = JSON.parse(row.dog_ids) as string[];
  const events: ReturnType<typeof outboxRow>[] = [];
  const emit = (channel: string, event: Parameters<typeof outboxRow>[1]) => {
    events.push(outboxRow(channel, event));
    return event.id;
  };
  const booking = { walker_id: row.walker_id, duration_minutes: row.duration_minutes, dog_ids: dogs };

  const made = make.map((walk) => {
    const walk_id = crypto.randomUUID();
    emit(CHANNELS.scheduled, envelope(TYPES.scheduled, { walk_id, scheduled_at: walk.scheduled_at, ...booking }, now));
    return { walk_id, ...walk };
  });
  const followed = follow.map(({ moved, ...walk }) => ({
    ...walk,
    event_id: moved ? emit(CHANNELS.rescheduled, envelope(TYPES.rescheduled, { ...walk, ...booking }, now)) : null,
  }));
  const cancelled = (cancel?.walks ?? []).map(({ walk_id, scheduled_at }) => ({
    walk_id,
    scheduled_at,
    event_id: emit(
      CHANNELS.cancelled,
      envelope(TYPES.cancelled, { walk_id, walker_id: row.walker_id, scheduled_at, cancelled_at: now, reason: cancel!.reason }, now),
    ),
  }));

  const revision = crypto.randomUUID();
  const written = { ...row, revision };
  const dogsOk = dogsChanged ? ownsAllDogs(row.walker_id, row.dog_ids) : sql`1`;
  const keys = Object.keys(written) as (keyof SeriesRow)[];
  const save =
    previous === null
      ? sql`INSERT INTO ${series} (${sql.join(keys.map((k) => sql.identifier(k)), sql`, `)})
          SELECT ${sql.join(keys.map((k) => sql`${written[k]}`), sql`, `)} WHERE ${dogsOk}`
      : sql`UPDATE ${series} SET ${sql.join(keys.map((k) => sql`${sql.identifier(k)} = ${written[k]}`), sql`, `)}
          WHERE series_id = ${row.series_id} AND revision = ${previous} AND ${dogsOk}`;
  // Everything after the first statement hangs on the revision it wrote.
  const saved = sql`EXISTS (SELECT 1 FROM ${series} WHERE series_id = ${row.series_id} AND revision = ${revision})`;
  const statements = [save];
  if (made.length > 0) {
    statements.push(sql`INSERT INTO ${walks}
      (walk_id, walker_id, series_id, occurrence_date, changed_alone, scheduled_at, duration_minutes, dog_ids, client_ids, status, notes, created_at)
      SELECT value ->> 'walk_id', ${row.walker_id}, ${row.series_id}, value ->> 'occurrence_date', 0, value ->> 'scheduled_at',
        ${row.duration_minutes}, ${row.dog_ids}, ${clientsOf(row.dog_ids)}, 'scheduled', ${row.notes}, ${now}
      FROM json_each(${JSON.stringify(made)}) WHERE ${saved}`);
  }
  if (followed.length > 0) {
    statements.push(sql`UPDATE walks SET scheduled_at = w.value ->> 'scheduled_at', duration_minutes = ${row.duration_minutes},
        dog_ids = ${row.dog_ids}, client_ids = ${clientsOf(row.dog_ids)}, notes = ${row.notes},
        last_event_id = coalesce(w.value ->> 'event_id', last_event_id)
      FROM json_each(${JSON.stringify(followed)}) AS w
      WHERE walks.walk_id = w.value ->> 'walk_id' AND walks.status = 'scheduled' AND walks.changed_alone = 0
        AND walks.scheduled_at = w.value ->> 'previous_scheduled_at' AND ${saved}`);
  }
  if (cancelled.length > 0) {
    // It gives up its day in the series, so the day can have a new walk if the
    // pause is lifted, and undoing the cancellation brings back a walk alone.
    statements.push(sql`UPDATE walks SET status = 'cancelled', cancelled_at = ${now}, cancellation_reason = ${cancel!.reason},
        occurrence_date = NULL, changed_alone = 1, last_event_id = w.value ->> 'event_id'
      FROM json_each(${JSON.stringify(cancelled)}) AS w
      WHERE walks.walk_id = w.value ->> 'walk_id' AND walks.status = 'scheduled'
        AND walks.scheduled_at = w.value ->> 'scheduled_at' AND ${saved}`);
  }
  if (events.length > 0) {
    // A new walk has no last_event_id, as with scheduleWalk.
    statements.push(sql`INSERT INTO outbox (event_id, channel, subject, envelope, created_at)
      SELECT e.value ->> 'event_id', e.value ->> 'channel', e.value ->> 'subject', e.value ->> 'envelope', ${now}
      FROM json_each(${JSON.stringify(events)}) AS e JOIN walks ON walks.walk_id = e.value ->> 'subject'
      WHERE ${saved} AND (walks.last_event_id = e.value ->> 'event_id' OR e.value ->> 'channel' = ${CHANNELS.scheduled})`);
  }
  const [first] = await d1.batch(
    statements.map((statement) => {
      const { sql: text, params } = dialect.sqlToQuery(statement);
      return d1.prepare(text).bind(...params);
    }),
  );
  return (first?.meta.changes ?? 0) > 0;
}

function loadSeries(db: Database, walkerId: string, seriesId: string) {
  return db
    .select()
    .from(series)
    .where(and(eq(series.walker_id, walkerId), eq(series.series_id, seriesId)))
    .get();
}

/** Every walk of the series that could still change, or whose day is taken. */
async function walksOf(db: Database, row: SeriesRow) {
  const rows = await db
    .select({
      walk_id: walks.walk_id,
      scheduled_at: walks.scheduled_at,
      occurrence_date: walks.occurrence_date,
      status: walks.status,
      changed_alone: walks.changed_alone,
    })
    .from(walks)
    .where(eq(walks.series_id, row.series_id))
    .all();
  return rows.map((walk) => ({ ...walk, changed_alone: walk.changed_alone === 1 }));
}

type Walks = Awaited<ReturnType<typeof walksOf>>;

function daysTaken(rows: Walks): Set<string> {
  return new Set(rows.flatMap((walk) => walk.occurrence_date ?? []));
}

/** Change a series that has not ended: `plan` works the change out from the
 * series and its walks as they are, again if another change gets in first. */
async function change(
  c: Context<AppEnv>,
  plan: (row: SeriesRow, made: Walks, today: string, now: string) => Change | string,
  dogsChanged = false,
) {
  const db = database(c.env.DB);
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await loadSeries(db, c.get("walkerId"), c.req.param("series_id") ?? "");
    if (!row) return notFound(c);
    const now = nowIso();
    if (row.ends_at !== null && row.ends_at <= now) {
      return problem(c, 409, "series_ended", "This series has ended; book a new one.");
    }
    const planned = plan(row, await walksOf(db, row), dateAt(now, row.time_zone), now);
    if (typeof planned === "string") return problem(c, 400, "invalid_series", planned);
    planned.row.ends_at = endsAt(planned.row.end_date, row.time_zone);
    if (await write(c.env.DB, planned, row.revision, now, dogsChanged)) {
      relayLater(c, db);
      return c.json(toApi(planned.row, now));
    }
    if (dogsChanged && !(await db.get<{ ok: number }>(sql`SELECT ${ownsAllDogs(row.walker_id, planned.row.dog_ids)} AS ok`))?.ok) {
      return problem(c, 400, "invalid_series", NOT_YOUR_DOGS);
    }
  }
  return problem(c, 409, "series_changed", "The series kept changing while it was being updated; try again.");
}

const later = (a: string, b: string) => (a > b ? a : b);

/** Cron: make the walks of the days that have come within the 8 weeks. */
export async function topUpSeries(d1: D1Database, now = nowIso()): Promise<number> {
  const db = database(d1);
  // The furthest-ahead zone is a day ahead of UTC; horizon() is exact.
  const due = await db
    .select()
    .from(series)
    .where(
      and(
        lt(series.made_through, addDays(horizon({ start_date: "2000-01-01", time_zone: "UTC" }, now), 1)),
        or(isNull(series.end_date), gt(series.end_date, series.made_through)),
      ),
    )
    .orderBy(asc(series.made_through))
    .limit(100)
    .all();
  let topped = 0;
  for (const row of due) {
    const through = horizon(row, now);
    if (through <= row.made_through) continue;
    const make = missingWalks(pattern(row), addDays(row.made_through, 1), through, new Set(), now);
    if (await write(d1, { row: { ...row, made_through: through }, make }, row.revision, now, false)) topped++;
    if (topped >= TOP_UPS) break;
  }
  return topped;
}

export const seriesRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const raw = c.req.query("include_ended");
    if (raw !== undefined && raw !== "true" && raw !== "false") {
      return problem(c, 400, "invalid_series", "include_ended must be true or false");
    }
    const now = nowIso();
    const rows = await database(c.env.DB)
      .select()
      .from(series)
      .where(
        and(
          eq(series.walker_id, c.get("walkerId")),
          raw === "true" ? undefined : or(isNull(series.ends_at), gt(series.ends_at, now)),
        ),
      )
      .orderBy(asc(series.start_time), asc(series.created_at), asc(series.series_id))
      .all();
    return c.json({ series: rows.map((row) => toApi(row, now)) });
  })
  .post("/", async (c) => {
    const body = await parseBody(c, CreateSeries, "invalid_series");
    if (!body.ok) return body.response;
    const { weekdays, dog_ids, notes, end_date, ...given } = body.value;
    const now = nowIso();
    const row: SeriesRow = {
      series_id: crypto.randomUUID(),
      walker_id: c.get("walkerId"),
      ...given,
      weekdays: inOrder(weekdays),
      dog_ids: JSON.stringify([...new Set(dog_ids)]),
      notes: notes || null,
      end_date: end_date ?? null,
      ends_at: endsAt(end_date ?? null, given.time_zone),
      pauses: "[]",
      made_through: horizon(given, now),
      revision: "",
      created_at: now,
    };
    const make = missingWalks(pattern(row), later(row.start_date, dateAt(now, row.time_zone)), row.made_through, new Set(), now);
    if (!(await write(c.env.DB, { row, make }, null, now, true))) return problem(c, 400, "invalid_series", NOT_YOUR_DOGS);
    relayLater(c, database(c.env.DB));
    return c.json(toApi(row, now), 201);
  })
  .get("/:series_id", async (c) => {
    const row = await loadSeries(database(c.env.DB), c.get("walkerId"), c.req.param("series_id"));
    return row ? c.json(toApi(row, nowIso())) : notFound(c);
  })
  .patch("/:series_id", async (c) => {
    const body = await parseBody(c, UpdateSeries, "invalid_series");
    if (!body.ok) return body.response;
    const { from: asked, reason, ...given } = body.value;
    return change(
      c,
      (before, made, today, now) => {
        if (asked > before.made_through) return `from: walks are only made up to ${before.made_through} so far`;
        const row: SeriesRow = {
          ...before,
          ...(given.weekdays ? { weekdays: inOrder(given.weekdays) } : {}),
          ...(given.start_time ? { start_time: given.start_time } : {}),
          ...(given.duration_minutes ? { duration_minutes: given.duration_minutes } : {}),
          ...(given.dog_ids ? { dog_ids: JSON.stringify([...new Set(given.dog_ids)]) } : {}),
          ...(given.notes === undefined ? {} : { notes: given.notes || null }),
          ...(given.end_date === undefined ? {} : { end_date: given.end_date || null }),
        };
        if (row.end_date !== null && row.end_date < row.start_date) return "end_date must not be before start_date";
        const from = later(asked, today);
        const after = pattern(row);
        const nearerEnd = row.end_date !== null && row.end_date < from ? later(addDays(row.end_date, 1), today) : from;
        const dropped = followers(made, nearerEnd).filter(
          (walk) =>
            (given.end_date !== undefined && row.end_date !== null && walk.occurrence_date > row.end_date) ||
            (given.weekdays && walk.occurrence_date >= from && !given.weekdays.includes(weekdayOf(walk.occurrence_date))),
        );
        const newDogs = !sameDogs(before.dog_ids, row.dog_ids);
        const newLength = row.duration_minutes !== before.duration_minutes;
        const restyled = given.start_time || given.duration_minutes || given.dog_ids || given.notes !== undefined;
        const follow = (restyled ? followers(made, from) : [])
          .filter((walk) => !dropped.includes(walk))
          .map(({ walk_id, occurrence_date, scheduled_at: previous_scheduled_at }) => {
            const scheduled_at = given.start_time ? instant(occurrence_date, row.start_time, row.time_zone) : previous_scheduled_at;
            return { walk_id, previous_scheduled_at, scheduled_at, moved: scheduled_at !== previous_scheduled_at || newDogs || newLength };
          });
        const make =
          given.weekdays || given.end_date !== undefined ? missingWalks(after, from, before.made_through, daysTaken(made), now) : [];
        return { row, make, follow, cancel: { walks: dropped, reason } };
      },
      given.dog_ids !== undefined,
    );
  })
  .post("/:series_id/end", async (c) => {
    const body = await parseBody(c, EndSeries, "invalid_series");
    if (!body.ok) return body.response;
    return change(c, (before, made, today) => {
      const from = later(body.value.from, today);
      const last = addDays(from, -1);
      const row = { ...before, end_date: before.end_date !== null && before.end_date < last ? before.end_date : last };
      return { row, make: [], cancel: { walks: scheduledBetween(made, before.time_zone, from, null), reason: body.value.reason } };
    });
  })
  .post("/:series_id/pause", async (c) => {
    const body = await parseBody(c, PauseSeries, "invalid_series");
    if (!body.ok) return body.response;
    const { from, to, reason } = body.value;
    return change(c, (before, made, today) => {
      const pauses = withPause(pattern(before).pauses, { from, to }).filter((p) => p.to >= today);
      if (pauses.length > MAX_PAUSES) return `a series can have at most ${MAX_PAUSES} pauses to come`;
      const row = { ...before, pauses: JSON.stringify(pauses) };
      return { row, make: [], cancel: { walks: scheduledBetween(made, before.time_zone, later(from, today), to), reason } };
    });
  })
  .post("/:series_id/resume", async (c) => {
    const body = await parseBody(c, ResumeSeries, "invalid_series");
    if (!body.ok) return body.response;
    return change(c, (before, made, today, now) => {
      const from = later(body.value.from, today);
      const row = { ...before, pauses: JSON.stringify(pausesUntil(pattern(before).pauses, from)) };
      return { row, make: missingWalks(pattern(row), from, row.made_through, daysTaken(made), now) };
    });
  });

function sameDogs(a: string, b: string): boolean {
  const before = new Set(JSON.parse(a) as string[]);
  const after = JSON.parse(b) as string[];
  return after.length === before.size && after.every((id) => before.has(id));
}
