import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { ApiWorld, Json } from "./world.ts";

const OTHER = "walker-other";
const LISTS = { clients: "client_id", dogs: "dog_id", walks: "walk_id" } as const;
type Records = Record<keyof typeof LISTS, Json[]>;

/** Everything a walker can read: what a copy of their records is made of. */
async function records(world: ApiWorld, walker?: string): Promise<Records> {
  const all = {} as Records;
  for (const list of Object.keys(LISTS) as (keyof typeof LISTS)[]) {
    await world.call("GET", `/${list}${list === "walks" ? "" : "?include_archived=true"}`, undefined, { walker });
    world.expectStatus(200, `listing ${list}`);
    assert.ok(Array.isArray(world.last.body?.[list]), `the body has a ${list} array`);
    all[list] = world.last.body![list];
  }
  return all;
}

const ids = (all: Records) => Object.entries(LISTS).flatMap(([list, id]) => all[list as keyof Records].map((r) => r[id])).sort();

Given("the walker has an archived client {string} with a dog {string}", async function (this: ApiWorld, name: string, dog: string) {
  const client = await this.createClient(name);
  await this.createDog(dog, client);
  await this.call("POST", `/clients/${client.client_id}/archive`);
  this.expectStatus(200, "archiving the client");
});

Given("the walker has a completed walk for {string}", async function (this: ApiWorld, dog: string) {
  const walk = await this.scheduleWalk([dog]);
  await this.call("POST", `/walks/${walk.walk_id}/complete`);
  this.expectStatus(200, "completing the walk");
});

Given("another walker has a client, a dog and a walk of their own", async function (this: ApiWorld) {
  const client = await this.createClient("Olive Other", {}, OTHER);
  await this.createDog("Theirs", client, {}, OTHER);
  await this.scheduleWalk(["Theirs"], { walker: OTHER });
  this.others = ids(await records(this, OTHER));
  assert.equal(this.others.length, 3);
});

When("the walker's records are listed via listClients, listDogs and listWalks with include_archived", async function (this: ApiWorld) {
  this.given = await records(this);
});

Then("the copy carries both clients, both dogs and the walk", function (this: ApiWorld) {
  const names = (list: "clients" | "dogs") => (this.given as Records)[list].map((r) => r.name).sort();
  assert.deepEqual(names("clients"), ["Alice Ahmed", "Ben Brooks"]);
  assert.deepEqual(names("dogs"), ["Biscuit", "Mango"]);
  assert.deepEqual((this.given as Records).walks.map((w) => w.status), ["completed"]);
});

Then("the copy carries nothing of the other walker's", function (this: ApiWorld) {
  assert.ok(!ids(this.given as Records).some((id) => this.others.includes(id)));
});

When(/^the account (?:is|was) closed via closeAccount$/, async function (this: ApiWorld) {
  await this.call("DELETE", "/account?confirm=delete_everything");
});

When("the account is closed via closeAccount without confirm", async function (this: ApiWorld) {
  await this.call("DELETE", "/account");
});

Then("the walker's client and dog are still there", async function (this: ApiWorld) {
  const all = await records(this);
  assert.deepEqual([all.clients.length, all.dogs.length], [1, 1]);
});

Then("the walker's clients, dogs and walks are all gone", async function (this: ApiWorld) {
  assert.deepEqual(ids(await records(this)), []);
  // Not only unlisted: the records themselves cannot be fetched.
  for (const [path, id] of [
    ["clients", this.clients.get("Alice Ahmed")!.client_id],
    ["dogs", this.dogs.get("Biscuit")!.dog_id],
    ["walks", this.walks.get("Biscuit")!.walk_id],
  ]) {
    await this.call("GET", `/${path}/${id}`);
    this.expectStatus(404, `fetching from ${path}`);
  }
});

/** Every table with a row that names the walker, by reading all of them. */
async function tablesNaming(world: ApiWorld): Promise<string[]> {
  const reply = await world.harness("GET", "/tables");
  const tables: Record<string, Json[]> = reply.body?.tables ?? assert.fail("the tables can be read");
  return Object.keys(tables).filter((t) => JSON.stringify(tables[t]).includes(world.walkerId()));
}

Then("the walk history carries no row for the walker", async function (this: ApiWorld) {
  // Long enough for events that were still in the queue to have arrived.
  await new Promise((r) => setTimeout(r, 2000));
  assert.deepEqual((await tablesNaming(this)).filter((t) => t.endsWith("_events")), []);
});

Then("the only trace of the walker is the note that their account was closed", async function (this: ApiWorld) {
  assert.deepEqual(await tablesNaming(this), ["closed_accounts"]);
});

Then("the other walker's client, dog and walk are still there", async function (this: ApiWorld) {
  assert.deepEqual(ids(await records(this, OTHER)), this.others);
});

Then("the roster carries only {string}", async function (this: ApiWorld, name: string) {
  assert.deepEqual((await records(this)).clients.map((c) => c.name), [name]);
});
