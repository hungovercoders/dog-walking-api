import { Hono } from "hono";
import type { AppEnv } from "./env";
import { requireWalker } from "./auth";
import { database } from "./db";
import { consumeDeadLetters, consumeEvents, DEAD_LETTER_QUEUE, pruneOutbox, raiseAlerts, replayFailures } from "./events/failures";
import { relayOutbox } from "./events/outbox";
import { problem } from "./problem";
import { accountRoutes, forgetClosedAccounts } from "./routes/account";
import { clientRoutes } from "./routes/clients";
import { dogRoutes } from "./routes/dogs";
import { seriesRoutes, topUpSeries } from "./routes/series";
import { walkRoutes } from "./routes/walks";
import { testRoutes } from "./testing";

const app = new Hono<AppEnv>();

app.onError((err, c) => {
  console.error(err);
  return problem(c, 500, "internal_error", "Something went wrong on our side.");
});
app.notFound((c) => problem(c, 404, "not_found", `No route ${c.req.method} ${c.req.path}`));

/** Liveness: the worker is running. Touches nothing else. */
app.get("/healthz", (c) => c.json({ ok: true }));

/** Readiness: the worker can also reach its database. The deploy calls this. */
app.get("/readyz", async (c) => {
  try {
    await c.env.DB.prepare("SELECT 1 FROM walks LIMIT 1").all();
    return c.json({ ok: true });
  } catch (err) {
    console.error("readyz: database check failed:", err);
    return problem(c, 503, "database_unavailable", "The database cannot be reached.");
  }
});

// The test harness exists only in test mode; elsewhere the paths do not exist.
app.use("/__test/*", async (c, next) => {
  if (c.env.AUTH_MODE !== "test") return c.notFound();
  await next();
});
app.route("/__test", testRoutes);

for (const prefix of ["/clients", "/dogs", "/walks", "/series", "/account"]) {
  app.use(prefix, requireWalker);
  app.use(`${prefix}/*`, requireWalker);
}
app.route("/clients", clientRoutes);
app.route("/dogs", dogRoutes);
app.route("/walks", walkRoutes);
app.route("/series", seriesRoutes);
app.route("/account", accountRoutes);

export default {
  fetch: app.fetch,

  /** Queue consumers: the walk events, and those the queue gave up on. */
  async queue(batch: MessageBatch<unknown>, env: AppEnv["Bindings"]) {
    const consume = batch.queue === DEAD_LETTER_QUEUE ? consumeDeadLetters : consumeEvents;
    await consume(database(env.DB), batch.messages);
  },

  /** Cron: make the repeating walks that have come due, drain anything the request-time relay could not publish, replay the
   * failed events someone asked for, alert on the rest, and tidy the outbox.
   * Each job runs whatever became of the others. */
  async scheduled(_event: ScheduledController, env: AppEnv["Bindings"], _ctx: ExecutionContext) {
    const db = database(env.DB);
    const jobs: Record<string, () => Promise<unknown>> = {
      // Before the relay, which publishes the events of the walks it makes.
      "repeating walks": () => topUpSeries(env.DB),
      "outbox relay": () => relayOutbox(db, env.EVENTS, env.AUTH_MODE === "test"),
      "failed event replay": () => replayFailures(db),
      alerts: () => raiseAlerts(db, env.ALERT_WEBHOOK_URL),
      "outbox pruning": () => pruneOutbox(db),
      "closed accounts": () => forgetClosedAccounts(db),
    };
    for (const [name, job] of Object.entries(jobs)) {
      try {
        await job();
      } catch (err) {
        console.warn(`${name} deferred:`, err instanceof Error ? err.message : err);
      }
    }
  },
} satisfies ExportedHandler<AppEnv["Bindings"]>;
