import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { addDays, dateAt, instant, weekdayOf, WEEKDAYS, type Weekday } from "../src/calendar.ts";
import type { ApiWorld, Json } from "./world.ts";


// The calendar helpers have unit tests of their own with written-out times.

const LONDON = "Europe/London";
const today = () => dateAt(new Date().toISOString(), LONDON);

function nextMonday(after = today()): string {
  let date = addDays(after, 1);
  while (weekdayOf(date) !== "monday") date = addDays(date, 1);
  return date;
}

/** The first day of a week of the series: week 1 starts on its start_date. */
function weekStart(world: ApiWorld, week: number): string {
  assert.ok(world.series, "a series is in play");
  return addDays(world.series.start_date, (week - 1) * 7);
}

const daysIn = (list: string) => list.split(", ") as Weekday[];

async function book(world: ApiWorld, dog: string, extra: Json, walker?: string): Promise<void> {
  const payload = {
    weekdays: ["monday"],
    start_time: "09:00",
    time_zone: LONDON,
    duration_minutes: 45,
    dog_ids: [(await world.ensureDog(dog, walker)).dog_id],
    notes: "Key safe by the back door",
    start_date: nextMonday(),
    ...extra,
  };
  world.given = payload;
  await world.call("POST", "/series", payload, { walker });
  if (world.last.status === 201) {
    world.series = world.last.body!;
    world.seriesByDog.set(dog, world.series);
  }
}

async function booked(world: ApiWorld, dog: string, extra: Json, walker?: string): Promise<void> {
  await book(world, dog, extra, walker);
  world.expectStatus(201, "booking the series");
}

/** The walks of the series in play, soonest first, with the date and time its clock reads. */
async function walksOf(world: ApiWorld): Promise<Json[]> {
  assert.ok(world.series, "a series is in play");
  const reply = world.last;
  await world.call("GET", "/walks");
  world.expectStatus(200, "listing the walks");
  const walks = (world.last.body!.walks as Json[]).filter((walk) => walk.series_id === world.series!.series_id);
  world.last = reply;
  return walks.map((walk) => {
    const date = dateAt(walk.scheduled_at, LONDON);
    const time = new Date(walk.scheduled_at).toLocaleTimeString("en-GB", { timeZone: LONDON, hour: "2-digit", minute: "2-digit" });
    return { ...walk, date, time };
  });
}

async function walksOfWeek(world: ApiWorld, week: number, status?: string): Promise<Json[]> {
  const from = weekStart(world, week);
  const walks = (await walksOf(world)).filter((walk) => walk.date >= from && walk.date < addDays(from, 7));
  return status ? walks.filter((walk) => walk.status === status) : walks;
}

/** The one walk of each of the weeks. */
async function weekly(world: ApiWorld, weeks: number[]): Promise<Json[]> {
  const found = [];
  for (const week of weeks) {
    const walks = await walksOfWeek(world, week);
    assert.equal(walks.length, 1, `week ${week} has one walk`);
    found.push(walks[0]!);
  }
  return found;
}

/** "1", "1 and 3" or "3 to 8" as the numbers they name. */
function weeksIn(text: string): number[] {
  const numbers = (text.match(/\d+/g) ?? []).map(Number);
  if (!text.includes(" to ")) return numbers;
  return Array.from({ length: numbers[1]! - numbers[0]! + 1 }, (_, n) => numbers[0]! + n);
}

async function eventFor(world: ApiWorld, walks: Json[], eventName: string): Promise<void> {
  assert.ok(walks.length > 0, "there are walks to have events");
  for (const walk of walks) {
    const rows = await world.outboxFor(walk.walk_id, eventName);
    assert.equal(rows.length, 1, `one ${eventName} event was committed for the walk on ${walk.date}`);
    assert.equal(new Date(rows[0]!.envelope.data.scheduled_at).toISOString(), new Date(walk.scheduled_at).toISOString());
  }
  const table = world.historyTable(eventName);
  for (const walk of walks) {
    await world.eventually(async () => (await world.historyFor(table, walk.walk_id))[0], `${eventName} to land in ${table}`);
  }
}

const post = (world: ApiWorld, action: string, body: Json) => world.call("POST", `/series/${world.series!.series_id}/${action}`, body);
const patch = (world: ApiWorld, body: Json) => world.call("PATCH", `/series/${world.series!.series_id}`, body);

// --- booking

When(
  /^the walker books "([^"]+)" on "([^"]+)" at "([^"]+)" from next Monday(?: with an end_date on the Monday of week (\d+))? via createSeries$/,
  async function (this: ApiWorld, dog: string, days: string, start_time: string, endWeek?: string) {
    const end = endWeek ? { end_date: addDays(nextMonday(), (Number(endWeek) - 1) * 7) } : {};
    await book(this, dog, { weekdays: daysIn(days), start_time, ...end });
  },
);

Given(
  /^the walker booked "([^"]+)" on "([^"]+)" at "([^"]+)" from next Monday(?: with an end_date on the Monday of week (\d+))?$/,
  async function (this: ApiWorld, dog: string, days: string, start_time: string, endWeek?: string) {
    const end = endWeek ? { end_date: addDays(nextMonday(), (Number(endWeek) - 1) * 7) } : {};
    await booked(this, dog, { weekdays: daysIn(days), start_time, ...end });
  },
);

Given(
  "the walker booked {string} on {string} at {string} from a month ago with an end_date a week ago",
  async function (this: ApiWorld, dog: string, days: string, start_time: string) {
    const dates = { start_date: addDays(today(), -30), end_date: addDays(today(), -7) };
    await booked(this, dog, { weekdays: daysIn(days), start_time, ...dates });
  },
);

Given(
  "the walker {string} booked their dog {string} on {string} at {string} from next Monday",
  async function (this: ApiWorld, walker: string, dog: string, days: string, start_time: string) {
    await booked(this, dog, { weekdays: daysIn(days), start_time }, walker);
  },
);

When(
  "the walker books {string} on {string} at {string} in {string} from the Monday before the clocks next change via createSeries",
  async function (this: ApiWorld, dog: string, days: string, start_time: string, time_zone: string) {
    const noon = (date: string) => instant(date, "12:00", time_zone).slice(11, 16);
    let monday = nextMonday();
    while (noon(monday) === noon(addDays(monday, 7))) monday = addDays(monday, 7);
    await book(this, dog, { weekdays: daysIn(days), start_time, time_zone, start_date: monday });
  },
);

When("the walker books {string} on every weekday at {string} from a week ago via createSeries", async function (this: ApiWorld, dog: string, start_time: string) {
  await book(this, dog, { weekdays: [...WEEKDAYS], start_time, start_date: addDays(today(), -7) });
});

When(/^the walker books a series with (.+) via createSeries$/, async function (this: ApiWorld, problem: string) {
  const start = nextMonday();
  const problems: Record<string, Json> = {
    "no weekdays": { weekdays: [] },
    "the same weekday twice": { weekdays: ["monday", "monday"] },
    "a day that is not one of monday, tuesday, wednesday, thursday, friday, saturday and sunday": { weekdays: ["someday"] },
    "a start_time of 24:00": { start_time: "24:00" },
    "a time_zone that does not exist": { time_zone: "Europe/Nowhere" },
    "an end_date before the start_date": { end_date: addDays(start, -1) },
    "no dog_ids": { dog_ids: [] },
    "a dog_id that is not one of the walker's dogs": { dog_ids: [crypto.randomUUID()] },
    "a dog_id of an archived dog": {},
    "a duration_minutes of 0": { duration_minutes: 0 },
    "a duration_minutes of 1441": { duration_minutes: 1441 },
    "notes of 4001 characters": { notes: "x".repeat(4001) },
  };
  const extra = problems[problem];
  assert.ok(extra, `unknown problem: ${problem}`);
  if (problem === "a dog_id of an archived dog") {
    await this.call("POST", `/dogs/${(await this.ensureDog("Biscuit")).dog_id}/archive`);
    this.expectStatus(200, "archiving the dog");
  }
  await book(this, "Biscuit", extra);
});

Then(/^the series carries a series_id, .+ and created_at$/, async function (this: ApiWorld) {
  const { series_id, created_at, pauses, ...rest } = this.last.body!;
  assert.match(series_id, /^[0-9a-f-]{36}$/);
  assert.ok(Math.abs(Date.now() - Date.parse(created_at)) < 60_000, "created_at is now");
  assert.deepEqual(pauses, []);
  assert.deepEqual(rest, this.given);
  await this.call("GET", `/series/${series_id}`);
  assert.deepEqual(this.last.body, this.series, "getSeries returns the same");
});

// --- its walks

When(/^week (\d+) of the series is over$/, async function (this: ApiWorld, week: string) {
  const now = instant(weekStart(this, Number(week) + 1), "00:01", LONDON);
  const reply = await this.harness("POST", "/top-up", { now });
  assert.equal(reply.status, 200, "topping up the series");
  await this.harness("POST", "/relay");
});

Then(
  /^there are (\d+) walks of the series, each scheduled at "([^"]+)" in its time_zone with the series_id, the duration_minutes, dog_ids and notes$/,
  async function (this: ApiWorld, count: string, time: string) {
    const walks = await walksOf(this);
    assert.equal(walks.length, Number(count));
    assert.equal(new Set(walks.map((walk) => walk.date)).size, walks.length, "no two on one day");
    for (const walk of walks) {
      assert.equal(walk.time, time);
      assert.equal(walk.status, "scheduled");
      assert.ok(this.given.weekdays.includes(weekdayOf(walk.date)), `${walk.date} is one of the weekdays`);
      const { duration_minutes, dog_ids, notes } = this.given;
      assert.deepEqual([walk.duration_minutes, walk.dog_ids, walk.notes], [duration_minutes, dog_ids, notes]);
    }
  },
);

Then(/^there are (\d+) (scheduled )?walks of the series$/, async function (this: ApiWorld, count: string, scheduled?: string) {
  const walks = await walksOf(this);
  assert.equal(walks.filter((walk) => !scheduled || walk.status === "scheduled").length, Number(count));
});

Then("a {string} event is guaranteed to be published for each of them", async function (this: ApiWorld, eventName: string) {
  await eventFor(this, await walksOf(this), eventName);
});

Then(
  /^a "([^"]+)" event is guaranteed to be published for each of the walks of weeks (.+)$/,
  async function (this: ApiWorld, eventName: string, weeks: string) {
    await eventFor(this, await weekly(this, weeksIn(weeks)), eventName);
  },
);

Then(
  "the first 2 walks of the series are both at {string} in {string}, but an hour apart on the UTC clock",
  async function (this: ApiWorld, time: string, timeZone: string) {
    assert.equal(timeZone, LONDON);
    const [first, second] = await walksOf(this);
    assert.deepEqual([first!.time, second!.time], [time, time]);
    const apart = Date.parse(second!.scheduled_at) - Date.parse(first!.scheduled_at) - 7 * 86_400_000;
    assert.equal(Math.abs(apart), 3_600_000);
  },
);

Then("every walk of the series is still to come", async function (this: ApiWorld) {
  const walks = await walksOf(this);
  // Today's was at midnight, so only the days after it.
  assert.equal(walks.length, 55);
  for (const walk of walks) assert.ok(Date.parse(walk.scheduled_at) > Date.now() - 5_000, walk.scheduled_at);
});

When("the first walk of the series is started via startWalk and completed via completeWalk", async function (this: ApiWorld) {
  this.currentWalk = (await walksOf(this))[0]!;
  await this.call("POST", `/walks/${this.currentWalk.walk_id}/start`);
  this.expectStatus(200, "starting the walk");
  await this.call("POST", `/walks/${this.currentWalk.walk_id}/complete`);
});

// --- one walk

When(/^the walk of week (\d+) (?:is|was) moved to "([^"]+)" via updateWalk$/, async function (this: ApiWorld, week: string, time: string) {
  const [walk] = await weekly(this, [Number(week)]);
  await this.call("PATCH", `/walks/${walk!.walk_id}`, { scheduled_at: instant(walk!.date, time, LONDON) });
  this.expectStatus(200, "moving the walk");
});

Given("the walk of week {int} was cancelled because {string} via cancelWalk", async function (this: ApiWorld, week: number, reason: string) {
  const [walk] = await weekly(this, [week]);
  await this.call("POST", `/walks/${walk!.walk_id}/cancel`, { reason });
  this.expectStatus(200, "cancelling the walk");
});

Given(/^the walk of week (\d+) was (?:started|completed) via (start|complete)Walk$/, async function (this: ApiWorld, week: string, action: string) {
  const [walk] = await weekly(this, [Number(week)]);
  await this.call("POST", `/walks/${walk!.walk_id}/${action}`);
  this.expectStatus(200, `${action} the walk`);
});

Given("every walk of the series was cancelled on its own because {string} via cancelWalk", async function (this: ApiWorld, reason: string) {
  for (const walk of await walksOf(this)) {
    await this.call("POST", `/walks/${walk.walk_id}/cancel`, { reason });
    this.expectStatus(200, "cancelling the walk");
  }
});

Then(/^the walks? of weeks? ([\d a-z]+) (?:is|are) (?:still )?at "([^"]+)"$/, async function (this: ApiWorld, weeks: string, time: string) {
  for (const week of weeksIn(weeks)) {
    const times = (await walksOfWeek(this, week, "scheduled")).map((walk) => walk.time);
    assert.deepEqual(times, [time], `the scheduled walks of week ${week}`);
  }
});

Then("the walk of week {int} is still {string}", async function (this: ApiWorld, week: number, status: string) {
  assert.equal((await weekly(this, [week]))[0]!.status, status);
});

Then(
  /^the walks of weeks ([\d a-z]+) are cancelled(?: with the reason "([^"]+)")?$/,
  async function (this: ApiWorld, weeks: string, reason?: string) {
    for (const walk of await weekly(this, weeksIn(weeks))) {
      assert.equal(walk.status, "cancelled", `the walk on ${walk.date}`);
      if (reason) assert.equal(walk.cancellation_reason, reason);
    }
  },
);

Then(/^weeks? ([\d a-z]+) (?:has|have) no scheduled walk$/, async function (this: ApiWorld, weeks: string) {
  assert.ok((await walksOf(this)).length > 0, "the series has walks");
  for (const week of weeksIn(weeks)) assert.deepEqual(await walksOfWeek(this, week, "scheduled"), []);
});

// --- this and all later ones

When(
  /^the start_time is changed to "([^"]+)" from the Monday of week (\d+) via updateSeries$/,
  async function (this: ApiWorld, start_time: string, week: string) {
    await patch(this, { from: weekStart(this, Number(week)), start_time });
    this.expectStatus(200, "changing the series");
  },
);

Given(
  "the dog_ids were changed to {string} and {string}, the duration_minutes to {int} and the notes to {string} from the Monday of week {int} via updateSeries",
  async function (this: ApiWorld, dogA: string, dogB: string, duration_minutes: number, notes: string, week: number) {
    const dog_ids = [(await this.ensureDog(dogA)).dog_id, (await this.ensureDog(dogB)).dog_id];
    await patch(this, { from: weekStart(this, week), dog_ids, duration_minutes, notes });
    this.expectStatus(200, "changing the series");
  },
);

Then(
  /^the walks of weeks ([\d a-z]+) are (\d+) minutes for "([^"]+)" and "([^"]+)" with the notes "([^"]+)"$/,
  async function (this: ApiWorld, weeks: string, minutes: string, dogA: string, dogB: string, notes: string) {
    const dogs = [dogA, dogB].map((name) => this.dogs.get(name)!.dog_id);
    for (const walk of await weekly(this, weeksIn(weeks))) {
      assert.deepEqual([walk.duration_minutes, walk.dog_ids, walk.notes], [Number(minutes), dogs, notes], `the walk on ${walk.date}`);
    }
  },
);

When(
  "the weekdays are changed to {string} from the Monday of week {int} with the reason {string} via updateSeries",
  async function (this: ApiWorld, days: string, week: number, reason: string) {
    await patch(this, { from: weekStart(this, week), weekdays: daysIn(days), reason });
  },
);

Then("the scheduled walks of week {int} are on {string}", async function (this: ApiWorld, week: number, days: string) {
  assert.deepEqual((await walksOfWeek(this, week, "scheduled")).map((walk) => weekdayOf(walk.date)), daysIn(days));
});

Then(
  "the Wednesday walk of week {int} is cancelled with the reason {string} and its {string} event is guaranteed",
  async function (this: ApiWorld, week: number, reason: string, eventName: string) {
    const [walk] = (await walksOfWeek(this, week)).filter((w) => weekdayOf(w.date) === "wednesday");
    assert.deepEqual([walk?.status, walk?.cancellation_reason], ["cancelled", reason]);
    await eventFor(this, [walk!], eventName);
  },
);

When("the end_date is cleared with an empty string from next Monday via updateSeries", async function (this: ApiWorld) {
  await patch(this, { from: this.series!.start_date, end_date: "" });
});

Then("the series carries no end_date", function (this: ApiWorld) {
  assert.ok(this.last.body?.series_id && !("end_date" in this.last.body));
});

// --- ending, pausing, resuming

When(
  /^the series (?:is|was) ended from (?:next Monday|the Monday of week (\d+)) because "([^"]+)" via endSeries$/,
  async function (this: ApiWorld, week: string | undefined, reason: string) {
    this.given = { from: weekStart(this, Number(week ?? 1)) };
    await post(this, "end", { ...this.given, reason });
    this.expectStatus(200, "ending the series");
  },
);

Then("the series carries an end_date the day before", function (this: ApiWorld) {
  assert.equal(this.last.body!.end_date, addDays(this.given.from, -1));
});

When(
  /^the series (?:is|was) paused from the Monday of week (\d+) to the Sunday of week (\d+) because "([^"]+)" via pauseSeries$/,
  async function (this: ApiWorld, from: string, to: string, reason: string) {
    this.given = { from: weekStart(this, Number(from)), to: addDays(weekStart(this, Number(to)), 6) };
    await post(this, "pause", { ...this.given, reason });
    this.expectStatus(200, "pausing the series");
  },
);

Then("the series carries the pause, with its from and to", function (this: ApiWorld) {
  assert.deepEqual(this.last.body!.pauses, [this.given]);
});

When("the series is resumed from the Monday of week {int} via resumeSeries", async function (this: ApiWorld, week: number) {
  await post(this, "resume", { from: weekStart(this, week) });
});

// --- lists, refusals, other walkers

When("the series are listed via listSeries", async function (this: ApiWorld) {
  await this.call("GET", "/series");
});

When("the series are listed via listSeries without a bearer_auth token", async function (this: ApiWorld) {
  await this.call("GET", "/series", undefined, { auth: false });
});

const idsIn = (world: ApiWorld): string[] => (world.last.body?.series as Json[]).map((series) => series.series_id);

Then("the series list carries the {string} series but not the {string} series", function (this: ApiWorld, dog: string, other: string) {
  assert.deepEqual(idsIn(this), [this.seriesByDog.get(dog)!.series_id]);
  assert.ok(this.seriesByDog.get(other), "the other series exists");
});

Then("both are listed when include_ended is true", async function (this: ApiWorld) {
  await this.call("GET", "/series?include_ended=true");
  assert.deepEqual(idsIn(this).sort(), [...this.seriesByDog.values()].map((series) => series.series_id).sort());
});

When(/^the ended series is \w+ via (\w+)Series$/, async function (this: ApiWorld, action: string) {
  const from = nextMonday();
  if (action === "update") await patch(this, { from: today(), start_time: "10:00" });
  else if (action === "end") await post(this, "end", { from, reason: "client_request" });
  else if (action === "pause") await post(this, "pause", { from, to: from, reason: "client_request" });
  else await post(this, "resume", { from });
});

When(/^the series is ((?:given|changed|ended for|paused with) .+)$/, async function (this: ApiWorld, change: string) {
  const from = this.series!.start_date;
  if (change === "given no weekdays via updateSeries") await patch(this, { from, weekdays: [] });
  else if (change === "given another walker's dog via updateSeries") {
    const mango = await this.ensureDog("Mango", "walker-omar");
    await patch(this, { from, dog_ids: [mango.dog_id] });
  } else if (change === "changed from a day later than the walks made so far via updateSeries") {
    await patch(this, { from: addDays(from, 56), start_time: "10:00" });
  } else if (change === "given an end_date before its start_date via updateSeries") await patch(this, { from, end_date: addDays(from, -1) });
  else if (change === "ended for a reason that is not declared via endSeries") await post(this, "end", { from, reason: "bored" });
  else if (change === "paused with a to before its from via pauseSeries") {
    await post(this, "pause", { from, to: addDays(from, -1), reason: "client_request" });
  } else assert.fail(`unknown change: ${change}`);
});

When(/^the dog "([^"]+)" is (?:archived|removed) via (archive|delete)Dog$/, async function (this: ApiWorld, name: string, action: string) {
  const path = `/dogs/${this.dogs.get(name)!.dog_id}`;
  await (action === "archive" ? this.call("POST", `${path}/archive`) : this.call("DELETE", path));
});

When("the walker {string} fetches that series_id via getSeries", async function (this: ApiWorld, walker: string) {
  await this.call("GET", `/series/${this.series!.series_id}`, undefined, { walker });
});

Then("the walker {string} does not see that series via listSeries", async function (this: ApiWorld, walker: string) {
  await this.call("GET", "/series?include_ended=true", undefined, { walker });
  this.expectStatus(200, "listing the series");
  assert.ok(!idsIn(this).includes(this.series!.series_id));
});
