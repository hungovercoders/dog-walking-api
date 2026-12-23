import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { ApiWorld } from "./world.ts";
import { carries, fieldList } from "./common.ts";

// --- scheduling

When(
  /^the walker schedules a (\d+) minute walk for "([^"]+)"(?: and "([^"]+)")? via scheduleWalk$/,
  async function (this: ApiWorld, minutes: string, dogA: string, dogB?: string) {
    const names = dogB ? [dogA, dogB] : [dogA];
    const dogIds = [];
    for (const n of names) dogIds.push((await this.ensureDog(n)).dog_id);
    const payload = {
      scheduled_at: new Date(Date.now() + 86_400_000).toISOString(),
      duration_minutes: Number(minutes),
      dog_ids: dogIds,
      notes: "Meet at the park gate",
    };
    this.given = payload;
    await this.call("POST", "/walks", payload);
    if (this.last.status === 201 && this.last.body) {
      this.currentWalk = this.last.body;
      for (const n of names) this.walks.set(n, this.last.body);
    }
  },
);

When(/^the walker schedules a walk with (.+) via scheduleWalk$/, async function (this: ApiWorld, problem: string) {
  const biscuit = await this.ensureDog("Biscuit");
  const payload: Record<string, unknown> = {
    scheduled_at: new Date(Date.now() + 86_400_000).toISOString(),
    duration_minutes: 30,
    dog_ids: [biscuit.dog_id],
  };
  if (problem === "no dog_ids") payload.dog_ids = [];
  else if (problem === "a dog_id that is not one of the walker's dogs") payload.dog_ids = [crypto.randomUUID()];
  else if (problem === "a dog_id of an archived dog") {
    await this.call("POST", `/dogs/${biscuit.dog_id}/archive`);
    this.expectStatus(200, "archiving the dog");
  } else if (problem === "a duration_minutes of 0") payload.duration_minutes = 0;
  else if (problem === "a duration_minutes of 1441") payload.duration_minutes = 1441;
  else if (problem === "21 dog_ids") payload.dog_ids = [biscuit.dog_id, ...Array.from({ length: 20 }, () => crypto.randomUUID())];
  else if (problem === "notes of 4001 characters") payload.notes = "x".repeat(4001);
  else assert.fail(`unknown problem: ${problem}`);
  await this.call("POST", "/walks", payload);
});

When(
  "the walker schedules a {int} minute walk for {string} with notes of {int} characters via scheduleWalk",
  async function (this: ApiWorld, minutes: number, dog: string, length: number) {
    await this.scheduleWalk([dog], { duration: minutes, notes: "é".repeat(length) });
  },
);

Then("the walk carries those notes and duration_minutes {int}", function (this: ApiWorld, minutes: number) {
  assert.deepEqual([this.last.body!.notes, this.last.body!.duration_minutes], [this.given.notes, minutes]);
});

Given("the walker scheduled a walk for {string}", async function (this: ApiWorld, dog: string) {
  await this.scheduleWalk([dog]);
});

Given("the walker scheduled a walk for {string} at {string}", async function (this: ApiWorld, dog: string, at: string) {
  await this.scheduleWalk([dog], { at });
});

Given("the walker scheduled a walk for {string} and started it", async function (this: ApiWorld, dog: string) {
  const walk = await this.scheduleWalk([dog]);
  await this.call("POST", `/walks/${walk.walk_id}/start`);
  this.expectStatus(200, "starting the walk");
  this.currentWalk = this.last.body;
});

Given(
  "the walker scheduled a walk for {string} and cancelled it because {string}",
  async function (this: ApiWorld, dog: string, reason: string) {
    const walk = await this.scheduleWalk([dog]);
    await this.call("POST", `/walks/${walk.walk_id}/cancel`, { reason });
    this.expectStatus(200, "cancelling the walk");
    this.walks.set(dog, this.last.body!);
  },
);

Given("the walker {string} scheduled a walk for their dog {string}", async function (this: ApiWorld, walker: string, dog: string) {
  await this.scheduleWalk([dog], { walker });
});

// --- fetching and listing

When("the walk is fetched by walk_id via getWalk", async function (this: ApiWorld) {
  await this.call("GET", `/walks/${this.currentWalk!.walk_id}`);
});

When("an unknown walk_id is fetched via getWalk", async function (this: ApiWorld) {
  await this.call("GET", `/walks/${crypto.randomUUID()}`);
});

When("the walker {string} fetches that walk_id via getWalk", async function (this: ApiWorld, walker: string) {
  this.currentWalker = walker;
  await this.call("GET", `/walks/${this.currentWalk!.walk_id}`, undefined, { walker });
});

When("the walks are listed via listWalks", async function (this: ApiWorld) {
  await this.call("GET", "/walks");
});

When("the walks are listed via listWalks without a bearer_auth token", async function (this: ApiWorld) {
  await this.call("GET", "/walks", undefined, { auth: false });
});

When(
  "the walks are listed via listWalks with scheduled_from {string} and scheduled_to {string}",
  async function (this: ApiWorld, from: string, to: string) {
    await this.call("GET", `/walks?scheduled_from=${encodeURIComponent(from)}&scheduled_to=${encodeURIComponent(to)}`);
  },
);

When("the walks are listed via listWalks with status {string}", async function (this: ApiWorld, status: string) {
  await this.call("GET", `/walks?status=${status}`);
});

function listedWalkIds(world: ApiWorld): string[] {
  const list: Record<string, unknown>[] = world.last.body?.walks;
  assert.ok(Array.isArray(list), "the body has a walks array");
  return list.map((w) => String(w.walk_id));
}

Then("the walks list carries the {string} walk before the {string} walk", function (this: ApiWorld, first: string, second: string) {
  const ids = listedWalkIds(this);
  const a = ids.indexOf(this.walks.get(first)!.walk_id);
  const b = ids.indexOf(this.walks.get(second)!.walk_id);
  assert.ok(a !== -1 && b !== -1, `both walks are listed`);
  assert.ok(a < b, `the ${first} walk is listed before the ${second} walk`);
});

Then("the walks list carries the {string} walk but not the {string} walk", function (this: ApiWorld, yes: string, no: string) {
  const ids = listedWalkIds(this);
  assert.ok(ids.includes(this.walks.get(yes)!.walk_id), `the ${yes} walk is listed`);
  assert.ok(!ids.includes(this.walks.get(no)!.walk_id), `the ${no} walk is not listed`);
});

Then("the walker {string} does not see the {string} walk via listWalks", async function (this: ApiWorld, walker: string, dog: string) {
  await this.call("GET", "/walks", undefined, { walker });
  this.expectStatus(200, "listing walks");
  assert.ok(!listedWalkIds(this).includes(this.walks.get(dog)!.walk_id), `the ${dog} walk is not listed`);
});

// --- amending

When("the walk's scheduled_at and duration_minutes are changed via updateWalk", async function (this: ApiWorld) {
  this.before = this.currentWalk;
  this.updated = { scheduled_at: new Date(Date.now() + 3 * 86_400_000).toISOString(), duration_minutes: 60 };
  await this.call("PATCH", `/walks/${this.currentWalk!.walk_id}`, this.updated);
});

When("the walk's duration_minutes is changed via updateWalk", async function (this: ApiWorld) {
  this.before = this.currentWalk;
  this.updated = { duration_minutes: 60 };
  await this.call("PATCH", `/walks/${this.currentWalk!.walk_id}`, this.updated);
});

Then("the walk's scheduled_at and duration_minutes are the new values", function (this: ApiWorld) {
  assert.equal(new Date(this.last.body!.scheduled_at).toISOString(), new Date(this.updated.scheduled_at).toISOString());
  assert.equal(this.last.body!.duration_minutes, this.updated.duration_minutes);
});

Then("the walk's dog_ids and notes are unchanged", function (this: ApiWorld) {
  assert.deepEqual(this.last.body!.dog_ids, this.before!.dog_ids);
  assert.equal(this.last.body!.notes, this.before!.notes);
});

// --- the walk body

Then("the walk status is {string}", function (this: ApiWorld, status: string) {
  assert.ok(this.last.body, "the response has a body");
  assert.equal(this.last.body!.status, status);
});

Then("the walk status is still {string}", function (this: ApiWorld, status: string) {
  assert.equal(this.last.body!.status, status);
});

Then(
  "the walk carries a walk_id, the scheduled_at, duration_minutes {int}, both dog_ids, the notes and created_at",
  function (this: ApiWorld, minutes: number) {
    const walk = this.last.body!;
    carries(walk, ["walk_id", "scheduled_at", "duration_minutes", "dog_ids", "notes", "created_at"], "the walk");
    assert.equal(walk.duration_minutes, minutes);
    assert.equal(new Date(walk.scheduled_at).toISOString(), new Date(this.given.scheduled_at).toISOString());
    assert.deepEqual([...walk.dog_ids].sort(), [...this.given.dog_ids].sort());
    assert.equal(walk.notes, this.given.notes);
  },
);

Then(/^the walk carries the (walk_id.+)$/, function (this: ApiWorld, fields: string) {
  carries(this.last.body, fieldList(fields), "the walk");
  assert.equal(this.last.body!.walk_id, this.currentWalk!.walk_id);
});

const MALFORMED: Record<string, string> = {
  "a scheduled_from that is not a date-time": "scheduled_from=next-tuesday",
  "a scheduled_to that is not a date-time": "scheduled_to=2026-13-45",
  "a status outside the declared statuses": "status=postponed",
  "a dog_id that is not a uuid": "dog_id=biscuit",
  "a client_id that is not a uuid": "client_id=alice",
  "an order outside the declared orders": "order=random",
  "a limit of 0": "limit=0",
  "a limit of 101": "limit=101",
  "a cursor this API did not issue": "cursor=page-2",
};

When(/^the walks are listed via listWalks with (an? (?!page).+)$/, async function (this: ApiWorld, filter: string) {
  const query = MALFORMED[filter] ?? assert.fail(`unknown filter: ${filter}`);
  await this.call("GET", `/walks?${query}`);
});

When("the walk's notes are cleared with an empty string via updateWalk", async function (this: ApiWorld) {
  this.before = this.currentWalk;
  assert.ok(this.currentWalk!.notes, "the walk had notes to clear");
  await this.call("PATCH", `/walks/${this.currentWalk!.walk_id}`, { notes: "" });
});

When(/^the walk's (scheduled_at|duration_minutes|dog_ids) is changed to a new value via updateWalk$/, async function (this: ApiWorld, field: string) {
  this.before = this.currentWalk;
  const values: Record<string, unknown> = {
    scheduled_at: new Date(Date.now() + 3 * 86_400_000).toISOString(),
    duration_minutes: 60,
    dog_ids: [(await this.ensureDog("Rex")).dog_id],
  };
  this.updated = { [field]: values[field] };
  await this.call("PATCH", `/walks/${this.before!.walk_id}`, this.updated);
});

When(
  /^the walk is updated with (new notes only|the scheduled_at, duration_minutes and dog_ids it already has) via updateWalk$/,
  async function (this: ApiWorld, update: string) {
    const { walk_id, scheduled_at, duration_minutes, dog_ids } = this.currentWalk!;
    const payload = update === "new notes only" ? { notes: "Use the side gate" } : { scheduled_at, duration_minutes, dog_ids };
    await this.call("PATCH", `/walks/${walk_id}`, payload);
  },
);

When("the walk is rescheduled twice via updateWalk", async function (this: ApiWorld) {
  this.before = this.currentWalk;
  for (const days of [3, 4]) {
    await this.call("PATCH", `/walks/${this.currentWalk!.walk_id}`, {
      scheduled_at: new Date(Date.now() + days * 86_400_000).toISOString(),
    });
    this.expectStatus(200, "rescheduling the walk");
  }
});

When("the walker schedules a walk for {string} with empty notes via scheduleWalk", async function (this: ApiWorld, dog: string) {
  await this.call("POST", "/walks", {
    scheduled_at: new Date(Date.now() + 86_400_000).toISOString(),
    duration_minutes: 30,
    dog_ids: [(await this.ensureDog(dog)).dog_id],
    notes: "",
  });
});

When("the walk's dog_ids are changed to {string} via updateWalk", async function (this: ApiWorld, dog: string) {
  await this.call("PATCH", `/walks/${this.currentWalk!.walk_id}`, { dog_ids: [this.dogs.get(dog)!.dog_id] });
});

// --- a dog's or a client's walks, and paging

Given("the walker scheduled a walk for {string}, another client's dog", async function (this: ApiWorld, dog: string) {
  await this.createDog(dog, await this.createClient(`Owner of ${dog}`));
  await this.scheduleWalk([dog]);
});

When("the walks are listed via listWalks with the dog_id of {string}", async function (this: ApiWorld, dog: string) {
  await this.call("GET", `/walks?dog_id=${this.dogs.get(dog)!.dog_id}`);
});

When("the walks are listed via listWalks with the client_id of the owner of {string}", async function (this: ApiWorld, dog: string) {
  await this.call("GET", `/walks?client_id=${this.dogs.get(dog)!.client_id}`);
});

When("the walker {string} lists walks with the dog_id of {string} via listWalks", async function (this: ApiWorld, walker: string, dog: string) {
  this.currentWalker = walker;
  await this.call("GET", `/walks?dog_id=${this.dogs.get(dog)!.dog_id}`);
});

When("the walks are listed via listWalks with order {string}", async function (this: ApiWorld, order: string) {
  await this.call("GET", `/walks?order=${order}`);
});

Then("the walks list carries the {string} walk", function (this: ApiWorld, dog: string) {
  assert.ok(listedWalkIds(this).includes(this.walks.get(dog)!.walk_id), `the ${dog} walk is listed`);
});

Then("the walks list is empty", function (this: ApiWorld) {
  assert.deepEqual(listedWalkIds(this), []);
});

Given("the walker scheduled 5 walks for {string}, two of them at the same time", async function (this: ApiWorld, dog: string) {
  for (const day of ["04", "02", "05", "02", "01"]) await this.scheduleWalk([dog], { at: `2026-11-${day}T09:00:00Z` });
});

When(
  "the walks are listed a page at a time via listWalks with limit {int} and order {string}",
  async function (this: ApiWorld, limit: number, order: string) {
    await this.call("GET", `/walks?order=${order}`);
    this.given = { all: listedWalkIds(this) };
    this.pages = [];
    let cursor: string | undefined;
    do {
      await this.call("GET", `/walks?order=${order}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      this.expectStatus(200, "listing a page of walks");
      cursor = this.last.body!.next_cursor;
      this.pages.push({ ids: listedWalkIds(this), cursor });
    } while (cursor && this.pages.length < 10);
  },
);

Then("there are {int} pages, and only the last carries no next_cursor", function (this: ApiWorld, count: number) {
  // The loop above stops at the first page without a cursor, so the count says the rest.
  assert.equal(this.pages.length, count);
  assert.equal(this.pages.at(-1)!.cursor, undefined);
});

Then("the pages together are the same walks, in the same order, as listing them without a limit", function (this: ApiWorld) {
  assert.equal(this.given.all.length, 5);
  assert.deepEqual(this.pages.flatMap((p) => p.ids), this.given.all);
});
