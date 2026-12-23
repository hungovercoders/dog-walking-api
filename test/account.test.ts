import { expect, it } from "vitest";
import { TYPES, envelope } from "../src/events/cloudevents";
import { recordFailure } from "../src/events/failures";
import { recordHistory } from "../src/events/history";
import { REMEMBER_CLOSED_DAYS, forgetClosedAccounts } from "../src/routes/account";
import { testDatabase } from "./database";

const event = (walk_id: string, time: string) =>
  envelope(TYPES.cancelled, { walk_id, walker_id: "u1", scheduled_at: time, cancelled_at: time, reason: "bad_weather" }, time);

it("an event that arrives after the account closed is not kept, and one from a fresh start is", async () => {
  const { sqlite, db } = testDatabase();
  sqlite.exec("INSERT INTO closed_accounts VALUES ('u1', '2026-12-23T09:00:00.000Z')");
  await recordHistory(db, event("before", "2026-12-23T08:59:00.000Z"));
  await recordHistory(db, event("after", "2026-12-23T09:01:00.000Z"));
  expect(sqlite.prepare("SELECT walk_id FROM walk_cancelled_events").all()).toEqual([{ walk_id: "after" }]);
});

it("a closed account's failed events are dropped, and the account is forgotten in time", async () => {
  const { sqlite, db } = testDatabase();
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  sqlite.prepare("INSERT INTO closed_accounts VALUES ('u1', ?), ('u2', ?)").run(daysAgo(1), daysAgo(REMEMBER_CLOSED_DAYS + 1));
  await recordFailure(db, "m1", event("w1", daysAgo(2)), "broken");
  await recordFailure(db, "m2", { ...event("w2", daysAgo(0)), id: "kept" }, "broken");
  await recordFailure(db, "not-an-event", null, "broken");
  await forgetClosedAccounts(db);
  expect(sqlite.prepare("SELECT event_id FROM failed_events ORDER BY event_id").all()).toEqual([{ event_id: "kept" }, { event_id: "not-an-event" }]);
  expect(sqlite.prepare("SELECT walker_id FROM closed_accounts").all()).toEqual([{ walker_id: "u1" }]);
});
