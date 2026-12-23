import { Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { ApiWorld, Json } from "./world.ts";

/** In every detail this scenario writes and nothing else, so finding it means
 * something was left behind. (The bare scenario id is in the walker ids too.) */
const marker = (world: ApiWorld) => `erase${world.scenarioId}`;
const mark = (world: ApiWorld, field: string) => `${field} ${marker(world)}`;

const CLIENT_FIELDS = ["name", "address", "notes", "vet_name", "vet_phone", "emergency_contact_name", "emergency_contact_phone", "phone"];

async function rows(world: ApiWorld): Promise<Record<string, Json[]>> {
  const reply = await world.harness("GET", "/tables");
  assert.equal(reply.status, 200);
  const tables: Record<string, Json[]> = reply.body!.tables;
  for (const table of ["clients", "dogs", "walks", "outbox", "walk_completed_events"]) {
    assert.ok(Array.isArray(tables[table]), `the dump covers ${table}`);
  }
  return tables;
}

/** The tables holding any of the marked details. */
function holding(world: ApiWorld, tables: Record<string, Json[]>): string[] {
  return Object.keys(tables).filter((t) => tables[t]!.some((row) => JSON.stringify(row).includes(marker(world))));
}

Given("the walker has a client with recognisable details and a dog with recognisable details", async function (this: ApiWorld) {
  const details = Object.fromEntries(CLIENT_FIELDS.map((f) => [f, f.endsWith("phone") ? marker(this) : mark(this, f)]));
  const client = await this.createClient("Alice Ahmed", { ...details, email: `${marker(this)}@example.com` });
  await this.createDog("Biscuit", client, { name: mark(this, "dog"), breed: mark(this, "breed"), notes: mark(this, "dog-notes") });
});

Given(
  "that dog has been on a completed walk, a cancelled walk and a rescheduled one, with recognisable notes",
  async function (this: ApiWorld) {
    const notes = mark(this, "walk-notes");
    const completed = await this.scheduleWalk(["Biscuit"], { notes });
    await this.call("PATCH", `/walks/${completed.walk_id}`, { duration_minutes: 60 });
    this.expectStatus(200, "rescheduling the walk");
    await this.call("POST", `/walks/${completed.walk_id}/complete`, { completion_notes: mark(this, "report") });
    this.expectStatus(200, "completing the walk");
    const cancelled = await this.scheduleWalk(["Biscuit"], { notes });
    await this.call("POST", `/walks/${cancelled.walk_id}/cancel`, { reason: "client_request" });
    this.expectStatus(200, "cancelling the walk");
    this.given = { completed: completed.walk_id, cancelled: cancelled.walk_id };
    assert.deepEqual(holding(this, await rows(this)).sort(), ["clients", "dogs", "walks"], "the details are there to be erased");
  },
);

const HISTORY = { completed: ["walk_scheduled_events", "walk_rescheduled_events", "walk_completed_events"], cancelled: ["walk_scheduled_events", "walk_cancelled_events"] };

async function inHistory(world: ApiWorld) {
  for (const [walk, tables] of Object.entries(HISTORY)) {
    for (const table of tables) {
      await world.eventually(async () => (await world.historyFor(table, world.given[walk]))[0], `the ${walk} walk in ${table}`);
    }
  }
}

Given("every event of those walks is in the walk history", async function (this: ApiWorld) {
  await inHistory(this);
});

Then("no row of any table contains any of those details", async function (this: ApiWorld) {
  assert.deepEqual(holding(this, await rows(this)), []);
});

Then("the walk history still has those walks", async function (this: ApiWorld) {
  await inHistory(this);
});
