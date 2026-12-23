import { Hono, type Context } from "hono";
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { AppEnv } from "../env";
import { database } from "../db";
import { clients, dogs } from "../db/schema";
import { emptyAsNull, nowIso, problem, scoped } from "../problem";
import { includeArchived, parseBody } from "../validate";

const name = z.string().trim().min(1, "name must not be blank");
// "Today" is the walker's today, and the furthest-ahead zone (UTC+14) is up
// to a day ahead of UTC, so the latest acceptable date is tomorrow in UTC.
const dateOfBirth = z.iso.date("date_of_birth must be a date (YYYY-MM-DD)").refine(
  (d) => d <= new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
  "date_of_birth must not be in the future",
);

const CAUTIONS = ["reactive_to_dogs", "reactive_to_people", "escape_risk", "pulls_on_lead", "senior", "medical"] as const;
const cautions = z
  .array(z.enum(CAUTIONS, { message: `each caution must be one of ${CAUTIONS.join(", ")}` }))
  .refine((list) => new Set(list).size === list.length, "cautions must not repeat");

const CreateDog = z.strictObject({
  client_id: z.uuid("client_id must be a uuid"),
  name,
  breed: z.string().optional(),
  date_of_birth: dateOfBirth.optional(),
  notes: z.string().optional(),
  cautions: cautions.optional(),
});
const UpdateDog = z.strictObject({
  name: name.optional(),
  breed: z.string().optional(),
  date_of_birth: z.union([dateOfBirth, z.literal("")]).optional(),
  notes: z.string().optional(),
  cautions: cautions.optional(),
});

type DogRow = typeof dogs.$inferSelect;

function toApi(row: DogRow) {
  return { ...scoped(row), ...(row.cautions ? { cautions: JSON.parse(row.cautions) as string[] } : {}) };
}

/** The stored form of a list of cautions: NULL when there are none. */
function storedCautions(list: readonly string[] | undefined): string | null {
  return list?.length ? JSON.stringify(list) : null;
}

function notFound(c: Context<AppEnv>) {
  return problem(c, 404, "dog_not_found", `No dog ${c.req.param("dog_id")}`);
}

function loadDog(c: Context<AppEnv>) {
  return database(c.env.DB)
    .select()
    .from(dogs)
    .where(and(eq(dogs.walker_id, c.get("walkerId")), eq(dogs.dog_id, c.req.param("dog_id") ?? "")))
    .get();
}

function hasOpenWalks(c: Context<AppEnv>) {
  return problem(c, 409, "dog_has_open_walks", "This dog is booked on an open walk; complete or cancel it first.");
}

/** SQL: dog ?1 is on no open walk of walker ?2. */
const NO_OPEN_WALK = `NOT EXISTS (SELECT 1 FROM walks, json_each(walks.dog_ids) AS booked
  WHERE booked.value = ?1 AND walks.walker_id = ?2 AND walks.status IN ('scheduled', 'in_progress'))`;

export const dogRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const archived = includeArchived(c, "invalid_dog");
    if (!archived.ok) return archived.response;
    const db = database(c.env.DB);
    const clientId = c.req.query("client_id");
    const conditions = [eq(dogs.walker_id, c.get("walkerId"))];
    if (clientId) conditions.push(eq(dogs.client_id, clientId));
    if (!archived.value) conditions.push(isNull(dogs.archived_at));
    const rows = await db
      .select()
      .from(dogs)
      .where(and(...conditions))
      .orderBy(desc(dogs.created_at), desc(dogs.dog_id))
      .all();
    return c.json({ dogs: rows.map(toApi) });
  })
  .post("/", async (c) => {
    const body = await parseBody(c, CreateDog, "invalid_dog");
    if (!body.ok) return body.response;
    const db = database(c.env.DB);
    const owner = await db
      .select({ archived_at: clients.archived_at })
      .from(clients)
      .where(and(eq(clients.walker_id, c.get("walkerId")), eq(clients.client_id, body.value.client_id)))
      .get();
    if (!owner) {
      return problem(c, 400, "invalid_dog", `client_id ${body.value.client_id} is not one of your clients`);
    }
    if (owner.archived_at) {
      return problem(c, 400, "invalid_dog", "client_id: that client is archived; restore them before adding a dog");
    }
    const row = {
      dog_id: crypto.randomUUID(),
      walker_id: c.get("walkerId"),
      client_id: body.value.client_id,
      name: body.value.name,
      breed: body.value.breed || null,
      date_of_birth: body.value.date_of_birth ?? null,
      notes: body.value.notes || null,
      cautions: storedCautions(body.value.cautions),
      archived_at: null,
      created_at: nowIso(),
    };
    await db.insert(dogs).values(row).run();
    return c.json(toApi(row), 201);
  })
  .get("/:dog_id", async (c) => {
    const row = await loadDog(c);
    return row ? c.json(toApi(row)) : notFound(c);
  })
  .patch("/:dog_id", async (c) => {
    const body = await parseBody(c, UpdateDog, "invalid_dog");
    if (!body.ok) return body.response;
    const { cautions: list, ...fields } = body.value;
    const changes = {
      ...(emptyAsNull(fields) as Partial<typeof dogs.$inferInsert>),
      ...(list ? { cautions: storedCautions(list) } : {}),
    };
    // An empty patch still has to answer with the row, so touch a column it already has.
    const row = await database(c.env.DB)
      .update(dogs)
      .set(Object.keys(changes).length > 0 ? changes : { dog_id: c.req.param("dog_id") })
      .where(and(eq(dogs.walker_id, c.get("walkerId")), eq(dogs.dog_id, c.req.param("dog_id"))))
      .returning()
      .get();
    return row ? c.json(toApi(row)) : notFound(c);
  })
  .post("/:dog_id/archive", async (c) => {
    // One statement, so a walk booked meanwhile cannot slip between check and change.
    await c.env.DB.prepare(
      `UPDATE dogs SET archived_at = ?3 WHERE dog_id = ?1 AND walker_id = ?2 AND archived_at IS NULL AND ${NO_OPEN_WALK}`,
    )
      .bind(c.req.param("dog_id"), c.get("walkerId"), nowIso())
      .run();
    const row = await loadDog(c);
    if (!row) return notFound(c);
    return row.archived_at === null ? hasOpenWalks(c) : c.json(toApi(row));
  })
  .post("/:dog_id/restore", async (c) => {
    await c.env.DB.prepare(
      `UPDATE dogs SET archived_at = NULL WHERE dog_id = ?1 AND walker_id = ?2
         AND EXISTS (SELECT 1 FROM clients WHERE clients.client_id = dogs.client_id AND clients.archived_at IS NULL)`,
    )
      .bind(c.req.param("dog_id"), c.get("walkerId"))
      .run();
    const row = await loadDog(c);
    if (!row) return notFound(c);
    if (row.archived_at !== null) {
      return problem(c, 409, "client_archived", "This dog's client is archived; restore the client first.");
    }
    return c.json(toApi(row));
  })
  .delete("/:dog_id", async (c) => {
    // One statement, so a walk booked meanwhile cannot slip between check and delete.
    const result = await c.env.DB.prepare(`DELETE FROM dogs WHERE dog_id = ?1 AND walker_id = ?2 AND ${NO_OPEN_WALK}`)
      .bind(c.req.param("dog_id"), c.get("walkerId"))
      .run();
    if (result.meta.changes > 0) return c.body(null, 204);
    return (await loadDog(c)) ? hasOpenWalks(c) : notFound(c);
  });
