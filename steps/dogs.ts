import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { ApiWorld } from "./world.ts";
import { carries, fieldList, TOO_LONG, tooLong } from "./common.ts";

Given("the client has a dog {string}", async function (this: ApiWorld, name: string) {
  await this.createDog(name, this.currentClient!);
});

Given("the walker has a dog {string}", async function (this: ApiWorld, name: string) {
  await this.ensureDog(name);
});

When("the walker adds a dog named {string} for that client_id via createDog", async function (this: ApiWorld, name: string) {
  const payload = {
    client_id: this.currentClient!.client_id,
    name,
    breed: "Cockapoo",
    date_of_birth: "2022-05-14",
    notes: "Pulls on the lead near squirrels",
  };
  this.given = payload;
  await this.call("POST", "/dogs", payload);
  if (this.last.status === 201 && this.last.body) {
    this.dogs.set(name, this.last.body);
    this.currentDog = this.last.body;
  }
});

When(/^the walker adds a dog with (.+) via createDog$/, async function (this: ApiWorld, problem: string) {
  const payload: Record<string, unknown> = { client_id: this.currentClient!.client_id, name: "Biscuit" };
  if (problem === "a blank name") payload.name = "";
  else if (problem === "a date_of_birth in the future") {
    payload.date_of_birth = new Date(Date.now() + 400 * 86_400_000).toISOString().slice(0, 10);
  } else if (problem === "a client_id that is not one of the walker's clients") payload.client_id = crypto.randomUUID();
  else if (problem === "an empty breed and notes") Object.assign(payload, { breed: "", notes: "" });
  else if (problem === "the client_id of an archived client") {
    await this.call("POST", `/clients/${this.currentClient!.client_id}/archive`);
    this.expectStatus(200, "archiving the client");
  } else if (problem === "a caution that is not on the list") payload.cautions = ["fluffy"];
  else if (problem === "the same caution twice") payload.cautions = ["senior", "senior"];
  else if (/^the cautions? "/.test(problem)) payload.cautions = quoted(problem);
  else if (TOO_LONG.test(problem)) Object.assign(payload, tooLong(problem));
  else assert.fail(`unknown problem: ${problem}`);
  await this.call("POST", "/dogs", payload);
  if (this.last.status === 201) this.currentDog = this.last.body;
});

When("the dog is fetched by dog_id via getDog", async function (this: ApiWorld) {
  await this.call("GET", `/dogs/${this.currentDog!.dog_id}`);
});

When("an unknown dog_id is fetched via getDog", async function (this: ApiWorld) {
  await this.call("GET", `/dogs/${crypto.randomUUID()}`);
});

When("the walker {string} fetches that dog_id via getDog", async function (this: ApiWorld, walker: string) {
  this.currentWalker = walker;
  await this.call("GET", `/dogs/${this.currentDog!.dog_id}`, undefined, { walker });
});

When("the dogs are listed via listDogs", async function (this: ApiWorld) {
  await this.call("GET", "/dogs");
});

When("the dogs are listed via listDogs filtered by that client_id", async function (this: ApiWorld) {
  // "that client_id" is the Background client, the one Biscuit belongs to.
  const client = this.clients.get("Alice Ahmed") ?? this.currentClient!;
  await this.call("GET", `/dogs?client_id=${client.client_id}`);
});

When("the dog's notes are changed via updateDog", async function (this: ApiWorld) {
  this.before = this.currentDog;
  this.updated = { notes: "Now fine with squirrels" };
  await this.call("PATCH", `/dogs/${this.currentDog!.dog_id}`, this.updated);
});

When("the dog is removed via deleteDog", async function (this: ApiWorld) {
  await this.call("DELETE", `/dogs/${this.currentDog!.dog_id}`);
});

Then("the dog carries a dog_id, the client_id, the name, and created_at", function (this: ApiWorld) {
  carries(this.last.body, ["dog_id", "client_id", "name", "created_at"], "the dog");
  assert.equal(this.last.body!.name, this.given.name);
  assert.equal(this.last.body!.client_id, this.given.client_id);
});

Then(/^the dog carries the (.+)$/, function (this: ApiWorld, fields: string) {
  carries(this.last.body, fieldList(fields), "the dog");
  assert.equal(this.last.body!.dog_id, this.currentDog!.dog_id);
});

Then("the dog's breed, date_of_birth and notes are the ones given", function (this: ApiWorld) {
  for (const f of ["breed", "date_of_birth", "notes"]) {
    assert.equal(this.last.body![f], this.given[f], `dog ${f}`);
  }
});

Then("the dog's notes are the new value", function (this: ApiWorld) {
  assert.equal(this.last.body!.notes, this.updated.notes);
});

Then(/^the dog's (.+) are unchanged$/, function (this: ApiWorld, fields: string) {
  for (const f of fieldList(fields)) {
    assert.ok(this.before![f] !== undefined, `the dog had a ${f} to keep`);
    assert.equal(this.last.body![f], this.before![f], `dog ${f}`);
  }
});

When("the dog's date_of_birth is cleared with an empty string via updateDog", async function (this: ApiWorld) {
  this.before = this.currentDog;
  await this.call("PATCH", `/dogs/${this.currentDog!.dog_id}`, { date_of_birth: "" });
});

When(
  "the walker adds a dog for that client_id born on the date it already is in the furthest-ahead time zone via createDog",
  async function (this: ApiWorld) {
    // en-CA formats as YYYY-MM-DD; Pacific/Kiritimati is UTC+14.
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Kiritimati" }).format(new Date());
    await this.call("POST", "/dogs", { client_id: this.currentClient!.client_id, name: "Newborn", date_of_birth: today });
  },
);

function dogNames(world: ApiWorld): string[] {
  const list: Record<string, unknown>[] = world.last.body?.dogs;
  assert.ok(Array.isArray(list), "the body has a dogs array");
  return list.map((d) => String(d.name));
}

Then("the dogs list carries {string} and {string}", function (this: ApiWorld, a: string, b: string) {
  const names = dogNames(this);
  assert.ok(names.includes(a) && names.includes(b), `${a} and ${b} are listed, got ${JSON.stringify(names)}`);
});

Then("the dogs list carries {string} but not {string}", function (this: ApiWorld, a: string, b: string) {
  const names = dogNames(this);
  assert.ok(names.includes(a), `${a} is listed, got ${JSON.stringify(names)}`);
  assert.ok(!names.includes(b), `${b} is not listed, got ${JSON.stringify(names)}`);
});

Then("the walker {string} does not see {string} via listDogs", async function (this: ApiWorld, walker: string, name: string) {
  await this.call("GET", "/dogs", undefined, { walker });
  this.expectStatus(200, "listing dogs");
  assert.ok(!dogNames(this).includes(name), `${name} is not listed`);
});

Then("fetching the dog via getDog returns {int}", async function (this: ApiWorld, status: number) {
  await this.call("GET", `/dogs/${this.currentDog!.dog_id}`);
  this.expectStatus(status, "fetching the dog");
});

// --- cautions

/** Every "quoted" word of a sentence. */
function quoted(text: string): string[] {
  return [...text.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
}

Then(/^the dog's cautions are (".+")$/, async function (this: ApiWorld, list: string) {
  assert.deepEqual(this.last.body?.cautions, quoted(list));
  await this.call("GET", `/dogs/${this.last.body!.dog_id}`);
  assert.deepEqual(this.last.body?.cautions, quoted(list), "and they were stored");
});

When("the dog's cautions are changed to {string} via updateDog", async function (this: ApiWorld, caution: string) {
  await this.call("PATCH", `/dogs/${this.currentDog!.dog_id}`, { cautions: [caution] });
});

Then("clearing the cautions with an empty list via updateDog leaves the dog with none", async function (this: ApiWorld) {
  await this.call("PATCH", `/dogs/${this.currentDog!.dog_id}`, { cautions: [] });
  this.expectStatus(200, "clearing the cautions");
  assert.equal(this.last.body!.cautions, undefined);
  assert.equal(this.last.body!.name, this.currentDog!.name);
});

// --- archiving

When(/^the dog (?:is|was) archived via archiveDog$/, async function (this: ApiWorld) {
  await this.call("POST", `/dogs/${this.currentDog!.dog_id}/archive`);
});

Given(/^the dog "([^"]+)" was (archived via archiveDog|removed via deleteDog)$/, async function (this: ApiWorld, name: string, how: string) {
  const { dog_id } = this.dogs.get(name)!;
  if (how.startsWith("archived")) await this.call("POST", `/dogs/${dog_id}/archive`);
  else await this.call("DELETE", `/dogs/${dog_id}`);
  this.expectStatus(how.startsWith("archived") ? 200 : 204, `${name} being ${how}`);
});

When("the dog is restored via restoreDog", async function (this: ApiWorld) {
  await this.call("POST", `/dogs/${this.currentDog!.dog_id}/restore`);
});

When("the walker {string} archives that dog_id via archiveDog", async function (this: ApiWorld, walker: string) {
  this.currentWalker = walker;
  await this.call("POST", `/dogs/${this.currentDog!.dog_id}/archive`);
});

Then("the dog carries an archived_at", function (this: ApiWorld) {
  carries(this.last.body, ["dog_id", "archived_at"], "the dog");
});
