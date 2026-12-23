import { Hono, type Context } from "hono";
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { AppEnv } from "../env";
import { database } from "../db";
import { clients } from "../db/schema";
import { LIMITS, name, notes, text } from "../limits";
import { emptyAsNull, nowIso, problem, scoped } from "../problem";
import { includeArchived, parseBody } from "../validate";

const email = z.email("email must be an email address").max(LIMITS.email, `email must be at most ${LIMITS.email} characters`);

const details = {
  phone: text(LIMITS.phone).optional(),
  address: text(LIMITS.address).optional(),
  notes: notes.optional(),
  vet_name: text(LIMITS.name).optional(),
  vet_phone: text(LIMITS.phone).optional(),
  emergency_contact_name: text(LIMITS.name).optional(),
  emergency_contact_phone: text(LIMITS.phone).optional(),
};
const CreateClient = z.strictObject({ name, email: email.optional(), ...details });
const UpdateClient = z.strictObject({
  name: name.optional(),
  email: z.union([email, z.literal("")]).optional(),
  ...details,
});

/** SQL: the walk belongs to client ?1 - recorded on it when it was booked, or
 * through a dog the client still has (walks booked before that was recorded). */
const CLIENTS_WALK = `(EXISTS (SELECT 1 FROM json_each(walks.client_ids) AS c WHERE c.value = ?1)
  OR EXISTS (SELECT 1 FROM json_each(walks.dog_ids) AS booked
             JOIN dogs ON dogs.dog_id = booked.value WHERE dogs.client_id = ?1))`;

/** SQL: none of client ?1's walks (walker ?2) is open. */
const NO_OPEN_WALK = `NOT EXISTS (SELECT 1 FROM walks WHERE walks.walker_id = ?2
  AND walks.status IN ('scheduled', 'in_progress') AND ${CLIENTS_WALK})`;

/** SQL: the series is for a dog of client ?1 (walker ?2). */
const CLIENTS_SERIES = `series.walker_id = ?2 AND EXISTS (SELECT 1 FROM json_each(series.dog_ids) AS booked
  JOIN dogs ON dogs.dog_id = booked.value WHERE dogs.client_id = ?1)`;

/** SQL: none of client ?1's dogs is booked on anything still to happen. */
const NOT_BOOKED = `${NO_OPEN_WALK} AND NOT EXISTS (SELECT 1 FROM series WHERE ${CLIENTS_SERIES}
  AND (series.ends_at IS NULL OR series.ends_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))`;

function notFound(c: Context<AppEnv>) {
  return problem(c, 404, "client_not_found", `No client ${c.req.param("client_id")}`);
}

function loadClient(c: Context<AppEnv>) {
  return database(c.env.DB)
    .select()
    .from(clients)
    .where(and(eq(clients.walker_id, c.get("walkerId")), eq(clients.client_id, c.req.param("client_id") ?? "")))
    .get();
}

async function stillBooked(c: Context<AppEnv>) {
  const free = await c.env.DB.prepare(`SELECT ${NO_OPEN_WALK} AS ok`).bind(c.req.param("client_id"), c.get("walkerId")).first<{ ok: number }>();
  return free?.ok
    ? problem(c, 409, "dog_has_series", "One of this client's dogs has a repeating walk; end it first.")
    : problem(c, 409, "dog_has_open_walks", "One of this client's dogs is booked on an open walk; complete or cancel it first.");
}

export const clientRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const archived = includeArchived(c, "invalid_client");
    if (!archived.ok) return archived.response;
    const db = database(c.env.DB);
    const rows = await db
      .select()
      .from(clients)
      .where(and(eq(clients.walker_id, c.get("walkerId")), archived.value ? undefined : isNull(clients.archived_at)))
      .orderBy(desc(clients.created_at), desc(clients.client_id))
      .all();
    return c.json({ clients: rows.map(scoped) });
  })
  .post("/", async (c) => {
    const body = await parseBody(c, CreateClient, "invalid_client");
    if (!body.ok) return body.response;
    const db = database(c.env.DB);
    const row = {
      client_id: crypto.randomUUID(),
      walker_id: c.get("walkerId"),
      name: body.value.name,
      email: body.value.email ?? null,
      phone: body.value.phone || null,
      address: body.value.address || null,
      notes: body.value.notes || null,
      vet_name: body.value.vet_name || null,
      vet_phone: body.value.vet_phone || null,
      emergency_contact_name: body.value.emergency_contact_name || null,
      emergency_contact_phone: body.value.emergency_contact_phone || null,
      archived_at: null,
      created_at: nowIso(),
    };
    await db.insert(clients).values(row).run();
    return c.json(scoped(row), 201);
  })
  .get("/:client_id", async (c) => {
    const row = await loadClient(c);
    return row ? c.json(scoped(row)) : notFound(c);
  })
  .patch("/:client_id", async (c) => {
    const body = await parseBody(c, UpdateClient, "invalid_client");
    if (!body.ok) return body.response;
    const db = database(c.env.DB);
    const where = and(eq(clients.walker_id, c.get("walkerId")), eq(clients.client_id, c.req.param("client_id")));
    // An empty patch still has to answer with the row, so touch a column it already has.
    const row = await db
      .update(clients)
      .set(Object.keys(body.value).length > 0 ? (emptyAsNull(body.value) as Partial<typeof clients.$inferInsert>) : { client_id: c.req.param("client_id") })
      .where(where)
      .returning()
      .get();
    if (!row) return notFound(c);
    return c.json(scoped(row));
  })
  .post("/:client_id/archive", async (c) => {
    const walkerId = c.get("walkerId");
    const clientId = c.req.param("client_id");
    const now = nowIso();
    // One batch, so a walk booked meanwhile cannot slip between the check and
    // the change. The dogs share the client's archived_at: that is how a
    // restore tells them from a dog archived on its own.
    const [, archived] = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE dogs SET archived_at = ?3 WHERE client_id = ?1 AND walker_id = ?2 AND archived_at IS NULL
           AND EXISTS (SELECT 1 FROM clients WHERE client_id = ?1 AND archived_at IS NULL) AND ${NOT_BOOKED}`,
      ).bind(clientId, walkerId, now),
      c.env.DB.prepare(
        `UPDATE clients SET archived_at = ?3 WHERE client_id = ?1 AND walker_id = ?2 AND archived_at IS NULL AND ${NOT_BOOKED}`,
      ).bind(clientId, walkerId, now),
    ]);
    const row = await loadClient(c);
    if (!row) return notFound(c);
    if (!archived?.meta.changes && row.archived_at === null) return stillBooked(c);
    return c.json(scoped(row));
  })
  .post("/:client_id/restore", async (c) => {
    const ids = [c.req.param("client_id"), c.get("walkerId")];
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE dogs SET archived_at = NULL WHERE client_id = ?1 AND walker_id = ?2
           AND archived_at = (SELECT archived_at FROM clients WHERE client_id = ?1)`,
      ).bind(...ids),
      c.env.DB.prepare("UPDATE clients SET archived_at = NULL WHERE client_id = ?1 AND walker_id = ?2").bind(...ids),
    ]);
    const row = await loadClient(c);
    return row ? c.json(scoped(row)) : notFound(c);
  })
  .delete("/:client_id", async (c) => {
    const ids = [c.req.param("client_id"), c.get("walkerId")];
    // One batch, so a walk booked meanwhile cannot slip between check and
    // delete. What was written about the client's walks goes with them: it can
    // describe their home (clients ADR-002).
    const [, , deleted] = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE walks SET notes = NULL, completion_notes = NULL WHERE walker_id = ?2 AND ${CLIENTS_WALK}
           AND EXISTS (SELECT 1 FROM clients WHERE client_id = ?1 AND walker_id = ?2)
           AND ${NOT_BOOKED}`,
      ).bind(...ids),
      c.env.DB.prepare(`UPDATE series SET notes = NULL WHERE ${CLIENTS_SERIES} AND ${NOT_BOOKED}`).bind(...ids),
      c.env.DB.prepare(`DELETE FROM clients WHERE client_id = ?1 AND walker_id = ?2 AND ${NOT_BOOKED}`).bind(...ids),
    ]);
    if (deleted?.meta.changes) return c.body(null, 204);
    return (await loadClient(c)) ? stillBooked(c) : notFound(c);
  });
