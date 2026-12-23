import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

// Column names are the contract's lower_snake_case attribute names, so a
// row is already API-shaped and a history row mirrors its ODCS column.

export const clients = sqliteTable(
  "clients",
  {
    client_id: text().primaryKey(),
    walker_id: text().notNull(),
    name: text().notNull(),
    email: text(),
    phone: text(),
    address: text(),
    notes: text(),
    vet_name: text(),
    vet_phone: text(),
    emergency_contact_name: text(),
    emergency_contact_phone: text(),
    archived_at: text(),
    created_at: text().notNull(),
  },
  (t) => [index("clients_walker_created").on(t.walker_id, t.created_at)],
);

export const dogs = sqliteTable(
  "dogs",
  {
    dog_id: text().primaryKey(),
    walker_id: text().notNull(),
    client_id: text()
      .notNull()
      .references(() => clients.client_id, { onDelete: "cascade" }),
    name: text().notNull(),
    breed: text(),
    date_of_birth: text(),
    notes: text(),
    /** JSON array from the contract's fixed list; NULL when there are none. */
    cautions: text(),
    /** Equal to the client's when the dog was archived along with them. */
    archived_at: text(),
    created_at: text().notNull(),
  },
  (t) => [index("dogs_walker_client").on(t.walker_id, t.client_id)],
);

export const walks = sqliteTable(
  "walks",
  {
    walk_id: text().primaryKey(),
    walker_id: text().notNull(),
    /** The series it was made for. */
    series_id: text(),
    /** Which day of the series it is the walk of, wherever it was moved to: no
     * second walk is made for that day. NULL once the series gave the day up. */
    occurrence_date: text(),
    /** 1 when it no longer follows changes to its series. */
    changed_alone: integer().notNull().default(0),
    scheduled_at: text().notNull(),
    duration_minutes: integer().notNull(),
    /** JSON array of dog ids - the contract's dog_ids. */
    dog_ids: text().notNull(),
    /** JSON array of the clients those dogs belong to, so a client's history
     * survives the removal of a dog. Internal: not part of the contract. */
    client_ids: text(),
    status: text().notNull(),
    notes: text(),
    /** How the walk went; `notes` is the booking's. Only on a completed walk. */
    completion_notes: text(),
    started_at: text(),
    completed_at: text(),
    cancelled_at: text(),
    cancellation_reason: text(),
    /** The envelope id of the event that last changed the walk. A lifecycle
     * transition sets it in the same UPDATE that checks the status, and the
     * outbox row is inserted only where it stuck, so two concurrent closes
     * yield one event. */
    last_event_id: text(),
    created_at: text().notNull(),
  },
  (t) => [
    index("walks_walker_scheduled").on(t.walker_id, t.scheduled_at),
    uniqueIndex("walks_series_day").on(t.series_id, t.occurrence_date),
  ],
);

/** A walk that repeats every week. Its walks are rows of `walks`. */
export const series = sqliteTable(
  "series",
  {
    series_id: text().primaryKey(),
    walker_id: text().notNull(),
    /** JSON array of weekday names, monday first. */
    weekdays: text().notNull(),
    start_time: text().notNull(),
    time_zone: text().notNull(),
    duration_minutes: integer().notNull(),
    dog_ids: text().notNull(),
    notes: text(),
    start_date: text().notNull(),
    end_date: text(),
    /** The end of end_date in time_zone, to compare with the clock in SQL. */
    ends_at: text(),
    /** JSON array of {from, to}: apart, and in order. */
    pauses: text().notNull(),
    /** The last day whose walk, if it has one, has been made. */
    made_through: text().notNull(),
    /** New with every change, so two at once cannot both apply. */
    revision: text().notNull(),
    created_at: text().notNull(),
  },
  (t) => [index("series_walker").on(t.walker_id), index("series_made_through").on(t.made_through)],
);

/** Transactional outbox: written in the same D1 batch as the aggregate
 * change, relayed to the queue afterwards (see the walks ADR-001). */
export const outbox = sqliteTable(
  "outbox",
  {
    event_id: text().primaryKey(),
    channel: text().notNull(),
    subject: text().notNull(),
    envelope: text().notNull(),
    created_at: text().notNull(),
    published_at: text(),
    attempts: integer().notNull().default(0),
    /** Lease: a relay that claims a row owns it until this instant, so
     * concurrent relays publish disjoint rows. */
    claimed_until: text(),
    /** When someone was told the row is stuck. */
    alerted_at: text(),
  },
  (t) => [
    index("outbox_unpublished").on(t.published_at, t.created_at),
    // The relay's ordering check: a walk's earlier unpublished events.
    index("outbox_subject_unpublished").on(t.subject, t.published_at, t.created_at),
  ],
);

// The walk history data contract (walks-events.odcs.yaml), one table per
// channel, deduplicated on event_id by INSERT OR IGNORE.

const envelopeColumns = {
  event_id: text().primaryKey(),
  event_type: text().notNull(),
  event_source: text().notNull(),
  event_time: text().notNull(),
  walk_id: text().notNull(),
  walker_id: text().notNull(),
  scheduled_at: text().notNull(),
};

export const walk_scheduled_events = sqliteTable("walk_scheduled_events", {
  ...envelopeColumns,
  duration_minutes: integer().notNull(),
  dog_ids: text().notNull(),
});

/** One row per change of time, length or dogs, so a walk can have several. */
export const walk_rescheduled_events = sqliteTable("walk_rescheduled_events", {
  ...envelopeColumns,
  previous_scheduled_at: text().notNull(),
  duration_minutes: integer().notNull(),
  dog_ids: text().notNull(),
});

export const walk_completed_events = sqliteTable("walk_completed_events", {
  ...envelopeColumns,
  started_at: text(),
  completed_at: text().notNull(),
  duration_minutes: integer().notNull(),
  dog_ids: text().notNull(),
});

export const walk_cancelled_events = sqliteTable("walk_cancelled_events", {
  ...envelopeColumns,
  cancelled_at: text().notNull(),
  reason: text().notNull(),
});

/** A completion or cancellation the walker undid. */
export const walk_reopened_events = sqliteTable("walk_reopened_events", {
  ...envelopeColumns,
  reopened_at: text().notNull(),
  reversed_event_id: text().notNull(),
  reversed_status: text().notNull(),
});

/** Walkers who closed their account, and when. An event of theirs may still be
 * on its way through the queue: this is how the history knows not to keep it.
 * The rows are pruned once nothing can still be in flight. */
export const closed_accounts = sqliteTable("closed_accounts", {
  walker_id: text().primaryKey(),
  closed_at: text().notNull(),
});

/** Walk events that could not be written to the history, kept until replayed. */
export const failed_events = sqliteTable("failed_events", {
  event_id: text().primaryKey(),
  envelope: text().notNull(),
  failed_at: text().notNull(),
  /** Why, when the consumer could tell; NULL from the dead letter queue. */
  error: text(),
  alerted_at: text(),
  /** Set by `npm run events:replay`; the cron job then replays the event. */
  replay_requested_at: text(),
});

/** Test-harness switches (AUTH_MODE=test only), e.g. publication_unavailable. */
export const test_flags = sqliteTable("test_flags", {
  key: text().primaryKey(),
  value: text().notNull(),
});
