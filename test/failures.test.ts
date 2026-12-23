import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHANNELS, TYPES, envelope } from "../src/events/cloudevents";
import {
  KEEP_PUBLISHED_DAYS,
  MAX_RETRIES,
  consumeDeadLetters,
  consumeEvents,
  pruneOutbox,
  raiseAlerts,
  replayFailures,
} from "../src/events/failures";
import { STUCK_AFTER } from "../src/events/outbox";
import { testDatabase } from "./database";

const HOOK = "https://alerts.test/hook";

function setup() {
  const { sqlite, db } = testDatabase();
  const all = (sql: string) => sqlite.prepare(sql).all() as Record<string, unknown>[];
  const event = envelope(
    TYPES.cancelled,
    { walk_id: "w1", walker_id: "u1", scheduled_at: "2026-12-24T09:00:00Z", cancelled_at: "2026-12-23T09:00:00Z", reason: "bad_weather" },
    "2026-12-23T09:00:00.000Z",
  );
  /** Break and mend the history, as a bad deploy and its fix would. */
  const breakHistory = () => sqlite.exec("ALTER TABLE walk_cancelled_events RENAME TO broken");
  const mendHistory = () => sqlite.exec("ALTER TABLE broken RENAME TO walk_cancelled_events");
  const post = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response("ok"));
  return { sqlite, db, all, event, breakHistory, mendHistory, post: post as typeof post & typeof fetch };
}

function message(body: unknown, attempts = 1) {
  return { id: "m1", timestamp: new Date(), body, attempts, ack: vi.fn(), retry: vi.fn() };
}

describe("walk events that fail", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("are retried, then kept with the reason, alerted on once, and reach the history after a replay", async () => {
    const t = setup();
    t.breakHistory();
    const early = message(t.event, MAX_RETRIES);
    await consumeEvents(t.db, [early]);
    expect(early.retry).toHaveBeenCalled();
    expect(t.all("SELECT * FROM failed_events")).toEqual([]);

    const last = message(t.event, MAX_RETRIES + 1);
    await consumeEvents(t.db, [last]);
    expect(last.ack).toHaveBeenCalled();
    const [row] = t.all("SELECT * FROM failed_events");
    expect(row).toMatchObject({ event_id: t.event.id, envelope: JSON.stringify(t.event), alerted_at: null });
    expect(row!.error).toBeTruthy();

    expect(await raiseAlerts(t.db, HOOK, t.post)).toBe(1);
    expect(await raiseAlerts(t.db, HOOK, t.post)).toBe(0);
    expect(t.post).toHaveBeenCalledTimes(1);
    expect(t.post.mock.calls[0]![1]!.body).toContain(t.event.id);

    // Nothing is replayed until it is asked for.
    t.mendHistory();
    expect(await replayFailures(t.db)).toBe(0);
    t.sqlite.exec("UPDATE failed_events SET replay_requested_at = 'now'");
    expect(await replayFailures(t.db)).toBe(1);
    expect(t.all("SELECT event_id FROM walk_cancelled_events")).toEqual([{ event_id: t.event.id }]);
    expect(t.all("SELECT * FROM failed_events")).toEqual([]);
  });

  it("are alerted on again when a replay fails", async () => {
    const t = setup();
    await consumeDeadLetters(t.db, [message(t.event)]);
    await raiseAlerts(t.db, HOOK, t.post);
    t.breakHistory();
    t.sqlite.exec("UPDATE failed_events SET replay_requested_at = 'now'");
    expect(await replayFailures(t.db)).toBe(0);
    expect(t.all("SELECT replay_requested_at FROM failed_events")).toEqual([{ replay_requested_at: null }]);
    expect(await raiseAlerts(t.db, HOOK, t.post)).toBe(1);
  });

  it("are kept from the dead letter queue, whatever they hold", async () => {
    const t = setup();
    const letters = [message(t.event), message("not an event"), message(null)];
    letters[2]!.id = "m2";
    await consumeDeadLetters(t.db, letters);
    for (const letter of letters) expect(letter.ack).toHaveBeenCalled();
    expect(t.all("SELECT event_id FROM failed_events ORDER BY event_id").map((r) => r.event_id)).toEqual([t.event.id, "m1", "m2"].sort());
  });

  it("keep their reason when the dead letter queue delivers them too", async () => {
    const t = setup();
    t.breakHistory();
    await consumeEvents(t.db, [message(t.event, MAX_RETRIES + 1)]);
    await consumeDeadLetters(t.db, [message(t.event)]);
    expect(t.all("SELECT error FROM failed_events")[0]!.error).toBeTruthy();
  });

  it("include an event of a type this version does not know", async () => {
    const t = setup();
    await consumeEvents(t.db, [message({ ...t.event, type: "com.hungovercoders.walks.future.v1" }, MAX_RETRIES + 1)]);
    expect(t.all("SELECT error FROM failed_events")[0]!.error).toContain("unknown event type");
  });

  it("stay due an alert when it cannot be sent", async () => {
    const t = setup();
    await consumeDeadLetters(t.db, [message(t.event)]);
    expect(await raiseAlerts(t.db, undefined, t.post)).toBe(0);
    const refused = vi.fn(async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    await expect(raiseAlerts(t.db, HOOK, refused)).rejects.toThrow("500");
    expect(await raiseAlerts(t.db, HOOK, t.post)).toBe(1);
  });
});

describe("the outbox", () => {
  const insert = "INSERT INTO outbox (event_id, channel, subject, envelope, created_at, published_at, attempts) VALUES (?, ?, 'w1', '{}', ?, ?, ?)";
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

  it("alerts once on a row that is stuck, not on one still being tried", async () => {
    const t = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    t.sqlite.prepare(insert).run("stuck", CHANNELS.scheduled, daysAgo(1), null, STUCK_AFTER);
    t.sqlite.prepare(insert).run("early", CHANNELS.scheduled, daysAgo(1), null, STUCK_AFTER - 1);
    expect(await raiseAlerts(t.db, HOOK, t.post)).toBe(1);
    expect(t.post.mock.calls[0]![1]!.body).toContain("stuck");
    expect(t.post.mock.calls[0]![1]!.body).not.toContain("early");
    expect(await raiseAlerts(t.db, HOOK, t.post)).toBe(0);
    vi.restoreAllMocks();
  });

  it("loses rows published long ago, and never an unpublished one", async () => {
    const t = setup();
    t.sqlite.prepare(insert).run("old", CHANNELS.scheduled, daysAgo(99), daysAgo(KEEP_PUBLISHED_DAYS + 1), 1);
    t.sqlite.prepare(insert).run("recent", CHANNELS.scheduled, daysAgo(99), daysAgo(KEEP_PUBLISHED_DAYS - 1), 1);
    t.sqlite.prepare(insert).run("unpublished", CHANNELS.scheduled, daysAgo(99), null, 1);
    await pruneOutbox(t.db);
    expect(t.all("SELECT event_id FROM outbox ORDER BY event_id").map((r) => r.event_id)).toEqual(["recent", "unpublished"]);
  });
});
