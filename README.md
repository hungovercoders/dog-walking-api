# dog-walking-api

The implementation of the **clients** and **walks** services of the
[dog-walking specs](https://github.com/hungovercoders/dog-walking-spec), on
Cloudflare Workers. The contracts decide what it does; this repo decides
how:

| Concern | Choice |
| --- | --- |
| HTTP | [Hono](https://hono.dev) on Workers, one route module per contract tag |
| Storage | D1 (SQLite) through Drizzle; migrations under `migrations/` |
| Identity | Clerk session JWTs (`AUTH_MODE=clerk`) restricted to `CLERK_AUTHORIZED_PARTIES`; the `sub` claim is the walker |
| Events | Transactional outbox in D1, relayed to a Cloudflare Queue; CloudEvents 1.0 envelopes |
| Walk history | The queue consumer (same worker) lands every event in the ODCS tables, deduped on `event_id` |
| Contract pin | `contracts.lock` → `task contracts:fetch` → read-only `.contracts/<service>/` |

The three repos:

- `dog-walking-spec` - OpenAPI, AsyncAPI, Gherkin features and the data
  contract. The record. Merges to its main cut `<service>/v<x.y.z>` tags.
- `dog-walking-api` (this) - implements both services behind the pinned tags.
- `dog-walking-web` - the SvelteKit app a walker uses, consuming the same pins.

## Running locally

```sh
npm install
task contracts:fetch        # the pinned specs, mocks and spec toolchain
task dev                    # wrangler dev on :8787, AUTH_MODE=test, fresh local D1
```

In test mode a request authenticates with `Authorization: Bearer
test:<walker_id>`; every record is scoped to that walker:

```sh
curl -s localhost:8787/clients -H 'authorization: Bearer test:walker-anna'
curl -s -X POST localhost:8787/__test/reset     # seed the mock fixtures (walker user_2walkeranna)
```

For Clerk locally, copy `.dev.vars.example` to `.dev.vars` with your
`CLERK_SECRET_KEY` and run `npx wrangler dev` (AUTH_MODE defaults to clerk).

## The definition of done

`task contracts:verify` runs, in order:

1. `task features` - the pinned feature files, bound strictly by
   `steps/*.ts`, against a worker `scripts/with-worker.mjs` starts on a
   fresh local D1 (127 scenarios), plus this repo's own `features/`, for what
   the contracts promise but cannot observe, such as erasure.
2. `task features:null` - the same suite against the spec toolchain's null
   service, which answers `200 {}` to everything; zero scenarios may pass.
3. `task schemathesis` - schema fuzz of both OpenAPI surfaces against a
   running worker at `BASE_URL`.
4. `task contracts:test` - Microcks replays every example in the spec
   repo's `mocks/` against the worker (`REST_ENDPOINT` as the containers
   reach it) and validates the responses against the OpenAPI. Needs Docker.

CI (`.github/workflows/ci.yml`) runs exactly these. `contract-converge.yml`
reruns them when Renovate bumps `contracts.lock` and wakes an agent only
when they are red (one-time settings in its header).

Test-only surface, mounted only when `AUTH_MODE=test`: `POST /__test/reset`
(fixtures), `GET /__test/history/<table>?walk_id=`, `GET
/__test/outbox?subject=`, `POST /__test/flags` (`publication_unavailable`),
`POST /__test/relay`, `POST /__test/replay`, `POST /__test/age` (moves a walk's
start, completion or cancellation into the past). `TEST_DEFAULT_WALKER` lets a
runner that cannot send headers (Microcks) act as the fixtures' walker; it
is ignored outside test mode.

## Repeating walks

A series (`src/routes/series.ts`) books ordinary walks: rows of `walks` with its
`series_id` and, in `occurrence_date`, the day of the series each is for. That day
is unique in a series, so no day gets two walks. `src/series.ts` works out which
walks there should be, and `src/calendar.ts` turns a time on the walker's clock
into an instant, clock changes included.

Walks are made 8 weeks ahead. The cron job makes those that have come due, a few
series at a time; `made_through` is the last day it has dealt with. Every change to
a series gives it a new `revision`, and the walks and events are written in the
same batch only if that revision went in, so a change and the cron job cannot
both act on the same series. A walk changed on its own is marked `changed_alone`
and no longer follows the series.

## Events

Every state change that promises an event writes the aggregate row and an
`outbox` row in one D1 batch. A relay publishes unpublished rows to the
`dog-walking-events` queue after the request (and every five minutes from
a cron trigger, so a queue outage delays events but never loses them).
The queue consumer writes `walk_scheduled_events`, `walk_rescheduled_events`,
`walk_completed_events`, `walk_cancelled_events` and `walk_reopened_events`
with `INSERT OR IGNORE` on the envelope id.
See the spec's `docs/adr-001-outbox.md`.

An event that still cannot be written to the history after 10 retries is kept
in the `failed_events` table with the reason. (If the database is down
throughout, it waits in the dead letter queue, whose consumer puts it in the
same table.) The cron job posts one alert for each failed event, and for each
outbox row unpublished after 10 attempts, to the webhook in the
`ALERT_WEBHOOK_URL` secret. Alerts carry event ids, nothing about a client.

Once the cause is fixed, ask for every failed event to be replayed:

```sh
npm run events:replay
npx wrangler d1 execute dog-walking --remote --command "SELECT event_id, failed_at, error FROM failed_events"
```

The cron job replays them within five minutes. An event that reaches the
history leaves the table; one that fails again stays there and is alerted on
again. Replaying is always safe, because the history ignores an event id it
already has.

Closing an account (`DELETE /account`) deletes every row the walker has, the
history and the outbox included. An event of theirs may still be in the queue,
so their walker id and the time stay in `closed_accounts` for 14 days, and the
consumer drops events older than that time.

Outbox rows are deleted 30 days after they were published. Unpublished rows
never are.

## Deploying

One-time, with `wrangler login`:

```sh
npx wrangler d1 create dog-walking            # paste the id into wrangler.jsonc
npx wrangler secret put CLERK_SECRET_KEY
npx wrangler secret put CLERK_AUTHORIZED_PARTIES   # the web app's origin(s), comma-separated
npx wrangler secret put ALERT_WEBHOOK_URL          # optional: a Slack or Discord incoming webhook
```

Then every push to `main` runs `.github/workflows/deploy.yml`. It first runs
the whole of `ci.yml` on that commit, and stops there if anything fails. Then
`release.yml` puts the commit on staging and, if that worked, on production. For
each it creates the events queue and its `-dlq` if they are missing, applies
migrations with `wrangler d1 migrations apply --remote`, runs `wrangler deploy`,
and calls `/readyz`, which queries D1. The run fails if that does not return
200. (`/healthz` only says the worker is up.)

Production is not touched while `CLERK_SECRET_KEY` or `CLERK_AUTHORIZED_PARTIES`
is missing from its worker, because the API refuses every token without them.

### Staging

`dog-walking-api-staging` is the `staging` environment in `wrangler.jsonc`, with
its own database and queues. The web app's Previews use it, so what is done in a
Preview never reaches production. It signs in through the same Clerk instance as
the Previews. One-time, after its first deploy:

```sh
npx wrangler secret put CLERK_SECRET_KEY --env staging   # the same key as the Previews
```

Until then it refuses every sign-in. The web app's README says how to load the
demo week into it.

Repository secrets: `CLOUDFLARE_API_TOKEN` (Workers Scripts, D1 and
Queues edit) and `CLOUDFLARE_ACCOUNT_ID`. Point the web app's
`API_BASE_URL` at the deployed worker.

### When a deploy goes wrong

- **Code:** `npx wrangler rollback` returns to the previous version, or
  `npx wrangler versions list` then `npx wrangler rollback <version-id>` to an
  earlier one. It does not undo migrations.
- **Data:** D1 Time Travel restores the whole database to a moment in the
  last 30 days (7 on the free plan). Find the point with `npx wrangler d1
  time-travel info dog-walking --timestamp=<RFC 3339 time>`, then run the
  `restore` command it prints. Everything written since is lost, so prefer a
  corrective migration when only some rows are wrong.

Because migrations run before the new code and a rollback leaves them in
place, every migration must also work with the previous version of the code:
add tables and nullable columns, and drop or rename only in a later release,
once nothing reads the old name.

## Changing the contract

Never here. A behaviour change starts in `dog-walking-spec` behind its
gates; when the tag lands, Renovate opens a PR bumping `contracts.lock`
and the converge workflow proves the implementation still satisfies it.
Regenerate `migrations/` with `npm run db:generate` and
`worker-configuration.d.ts` with `npm run types` after schema or
wrangler.jsonc changes; CI fails if either is stale.
