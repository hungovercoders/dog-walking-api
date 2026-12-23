import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { ApiWorld } from "./world.ts";
import { carries, fieldList, ofLength, TOO_LONG, tooLong } from "./common.ts";

Given("the walker has a client {string}", async function (this: ApiWorld, name: string) {
  await this.createClient(name);
});

Given("the walker has a client {string} with a dog {string}", async function (this: ApiWorld, client: string, dog: string) {
  const c = await this.createClient(client);
  await this.createDog(dog, c);
});

Given("the walker {string} has a client {string}", async function (this: ApiWorld, walker: string, name: string) {
  await this.createClient(name, {}, walker);
});

Given(
  "the walker {string} has a client {string} with a dog {string}",
  async function (this: ApiWorld, walker: string, client: string, dog: string) {
    const c = await this.createClient(client, {}, walker);
    await this.createDog(dog, c, {}, walker);
  },
);

When("the walker adds a client named {string} via createClient", async function (this: ApiWorld, name: string) {
  const payload = {
    name,
    email: "alice@example.com",
    phone: "+44 7700 900001",
    address: "1 Park Lane, Cardiff",
    notes: "Key under the plant pot",
  };
  this.given = payload;
  await this.call("POST", "/clients", payload);
  if (this.last.status === 201 && this.last.body) {
    this.clients.set(name, this.last.body);
    this.currentClient = this.last.body;
  }
});

When(/^the walker adds a client with (.+) via createClient$/, async function (this: ApiWorld, problem: string) {
  const payload: Record<string, unknown> = { name: "Alice Ahmed", email: "alice@example.com" };
  if (problem === "a blank name") payload.name = "   ";
  else if (problem === "an email that is not an email address") payload.email = "not-an-email";
  else if (problem === "an empty phone, address and notes") Object.assign(payload, { phone: "", address: "", notes: "" });
  else if (problem === "a vet and an emergency contact") Object.assign(payload, CONTACTS);
  else if (TOO_LONG.test(problem)) Object.assign(payload, tooLong(problem));
  else assert.fail(`unknown problem: ${problem}`);
  await this.call("POST", "/clients", payload);
});

When("the client is fetched by client_id via getClient", async function (this: ApiWorld) {
  await this.call("GET", `/clients/${this.currentClient!.client_id}`);
});

When("an unknown client_id is fetched via getClient", async function (this: ApiWorld) {
  await this.call("GET", `/clients/${crypto.randomUUID()}`);
});

When("the walker {string} fetches that client_id via getClient", async function (this: ApiWorld, walker: string) {
  this.currentWalker = walker;
  await this.call("GET", `/clients/${this.currentClient!.client_id}`, undefined, { walker });
});

When("the roster is listed via listClients", async function (this: ApiWorld) {
  await this.call("GET", "/clients");
});

When("the roster is listed via listClients without a bearer_auth token", async function (this: ApiWorld) {
  await this.call("GET", "/clients", undefined, { auth: false });
});

When("the client's phone is changed via updateClient", async function (this: ApiWorld) {
  this.before = this.currentClient;
  this.updated = { phone: "+44 7700 900002" };
  await this.call("PATCH", `/clients/${this.currentClient!.client_id}`, this.updated);
});

When("the client is removed via deleteClient", async function (this: ApiWorld) {
  await this.call("DELETE", `/clients/${this.currentClient!.client_id}`);
});

Then("the client carries a client_id, the name, and created_at", function (this: ApiWorld) {
  carries(this.last.body, ["client_id", "name", "created_at"], "the client");
  assert.equal(this.last.body!.name, this.given.name);
});

Then(/^the client carries the (.+)$/, function (this: ApiWorld, fields: string) {
  carries(this.last.body, fieldList(fields), "the client");
  assert.equal(this.last.body!.client_id, this.currentClient!.client_id);
});

Then("the client's email, phone, address and notes are the ones given", function (this: ApiWorld) {
  for (const f of ["email", "phone", "address", "notes"]) {
    assert.equal(this.last.body![f], this.given[f], `client ${f}`);
  }
});

Then("the client's phone is the new value", function (this: ApiWorld) {
  assert.equal(this.last.body!.phone, this.updated.phone);
});

Then(/^the client's (.+) are unchanged$/, function (this: ApiWorld, fields: string) {
  for (const f of fieldList(fields)) {
    assert.ok(this.before![f] !== undefined, `the client had a ${f} to keep`);
    assert.equal(this.last.body![f], this.before![f], `client ${f}`);
  }
});

When("the client's email is cleared with an empty string via updateClient", async function (this: ApiWorld) {
  this.before = this.currentClient;
  await this.call("PATCH", `/clients/${this.currentClient!.client_id}`, { email: "" });
});

Then("the clients list carries {string} before {string}", function (this: ApiWorld, first: string, second: string) {
  const list: Record<string, unknown>[] = this.last.body?.clients;
  assert.ok(Array.isArray(list), "the body has a clients array");
  const names = list.map((c) => c.name);
  const a = names.indexOf(first);
  const b = names.indexOf(second);
  assert.ok(a !== -1 && b !== -1, `${first} and ${second} are listed, got ${JSON.stringify(names)}`);
  assert.ok(a < b, `${first} is listed before ${second}`);
});

Then("the walker {string} does not see {string} via listClients", async function (this: ApiWorld, walker: string, name: string) {
  await this.call("GET", "/clients", undefined, { walker });
  this.expectStatus(200, "listing clients");
  const list: Record<string, unknown>[] = this.last.body?.clients;
  assert.ok(Array.isArray(list), "the body has a clients array");
  assert.ok(!list.some((c) => c.name === name), `${name} is not listed`);
});

Then("fetching the client via getClient returns {int}", async function (this: ApiWorld, status: number) {
  await this.call("GET", `/clients/${this.currentClient!.client_id}`);
  this.expectStatus(status, "fetching the client");
});

// --- vet and emergency contact

const CONTACTS = {
  vet_name: "Riverside Vets",
  vet_phone: "+44 29 2000 0001",
  emergency_contact_name: "Sam Ahmed",
  emergency_contact_phone: "+44 7700 900009",
};

Then("the client's vet_name, vet_phone, emergency_contact_name and emergency_contact_phone are the ones given", function (this: ApiWorld) {
  for (const [field, value] of Object.entries(CONTACTS)) assert.equal(this.last.body![field], value, `client ${field}`);
});

When("the client's vet_name and vet_phone are set via updateClient", async function (this: ApiWorld) {
  this.updated = { vet_name: "Hilltop Vets", vet_phone: "+44 29 2000 0002" };
  await this.call("PATCH", `/clients/${this.currentClient!.client_id}`, this.updated);
});

Then("the client's vet_name and vet_phone are the new values", function (this: ApiWorld) {
  assert.equal(this.last.body!.vet_name, this.updated.vet_name);
  assert.equal(this.last.body!.vet_phone, this.updated.vet_phone);
});

Then("clearing the vet_phone with an empty string via updateClient leaves the client with none", async function (this: ApiWorld) {
  await this.call("PATCH", `/clients/${this.currentClient!.client_id}`, { vet_phone: "" });
  this.expectStatus(200, "clearing the vet_phone");
  assert.equal(this.last.body!.vet_phone, undefined);
  assert.equal(this.last.body!.vet_name, this.updated.vet_name, "the vet_name is kept");
});

// --- archiving

When(/^the client (?:is|was) archived via archiveClient$/, async function (this: ApiWorld) {
  await this.call("POST", `/clients/${this.currentClient!.client_id}/archive`);
});

When("the client is restored via restoreClient", async function (this: ApiWorld) {
  await this.call("POST", `/clients/${this.currentClient!.client_id}/restore`);
});

When("the walker {string} archives that client_id via archiveClient", async function (this: ApiWorld, walker: string) {
  this.currentWalker = walker;
  await this.call("POST", `/clients/${this.currentClient!.client_id}/archive`);
});

Then("the client carries an archived_at", function (this: ApiWorld) {
  carries(this.last.body, ["client_id", "archived_at"], "the client");
});

Then(
  /^"([^"]+)" is (not )?listed via (listClients|listDogs)( with include_archived)?$/,
  async function (this: ApiWorld, name: string, not: string | undefined, operation: string, all: string | undefined) {
    const list = operation === "listClients" ? "clients" : "dogs";
    await this.call("GET", `/${list}${all ? "?include_archived=true" : ""}`);
    this.expectStatus(200, `listing ${list}`);
    const rows: Record<string, unknown>[] = this.last.body?.[list];
    assert.ok(Array.isArray(rows), `the body has a ${list} array`);
    assert.equal(rows.some((r) => r.name === name), !not, `${name} is ${not ?? ""}listed, got ${JSON.stringify(rows.map((r) => r.name))}`);
  },
);

When(
  /^the (?:roster is listed via listClients|dogs are listed via listDogs) with an include_archived that is not true or false$/,
  async function (this: ApiWorld) {
    // Both lists take the same filter; the scenario is about either.
    for (const list of ["clients", "dogs"]) {
      await this.call("GET", `/${list}?include_archived=maybe`);
      this.expectStatus(400, `listing ${list} with a malformed filter`);
    }
  },
);

// --- what goes with a removed client

Given("the walker completed a walk for {string} with notes and completion_notes", async function (this: ApiWorld, dog: string) {
  const walk = await this.scheduleWalk([dog], { notes: "Key safe 1234" });
  await this.call("POST", `/walks/${walk.walk_id}/complete`, { completion_notes: "Left the key with Alice" });
  this.expectStatus(200, "completing the walk");
  carries(this.last.body, ["notes", "completion_notes"], "the completed walk");
});

Then("the walk can still be fetched via getWalk, with no notes and no completion_notes", async function (this: ApiWorld) {
  const walk = await this.refreshWalk();
  assert.equal(walk.status, "completed");
  assert.equal(walk.notes, undefined);
  assert.equal(walk.completion_notes, undefined);
});

When("the walker fills in every field of a client as far as it goes via createClient", async function (this: ApiWorld) {
  const limits = {
    name: 100,
    email: 254,
    phone: 32,
    address: 500,
    notes: 4000,
    vet_name: 100,
    vet_phone: 32,
    emergency_contact_name: 100,
    emergency_contact_phone: 32,
  };
  this.given = Object.fromEntries(Object.entries(limits).map(([field, length]) => [field, ofLength(field, length)]));
  await this.call("POST", "/clients", this.given);
  this.currentClient = this.last.body;
});

Then("the client can be fetched with all of it via getClient", async function (this: ApiWorld) {
  await this.call("GET", `/clients/${this.currentClient!.client_id}`);
  this.expectStatus(200, "fetching the client");
  const { client_id: _id, created_at: _at, ...rest } = this.last.body!;
  assert.deepEqual(rest, this.given);
});
