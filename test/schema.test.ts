import { getTableColumns, getTableName, is } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import * as schema from "../src/db/schema";

/** Tables whose rows outlive the client they refer to (clients ADR-002 in the
 * spec): the walk history and the outbox may only hold identifiers, times,
 * durations and cancel reasons. */
const PERSONAL = /name|email|phone|address|notes|contact|breed|birth|vet/;
/** "table.column" entries that look personal and have been judged not to be. */
const ALLOWED: string[] = [];

const tables = Object.values(schema).filter((t) => is(t, SQLiteTable)) as SQLiteTable[];

describe("tables that outlive a client", () => {
  const lasting = tables.filter((t) => /_events$|^outbox$|^closed_accounts$/.test(getTableName(t)));

  it("are the history tables and the outbox", () => {
    expect(lasting.map(getTableName)).toEqual(
      expect.arrayContaining(["outbox", "failed_events", "walk_scheduled_events", "walk_rescheduled_events", "walk_completed_events", "walk_cancelled_events", "walk_reopened_events"]),
    );
  });

  it("have no column that sounds like personal data", () => {
    const suspect = lasting.flatMap((t) =>
      Object.values(getTableColumns(t))
        .map((column) => `${getTableName(t)}.${column.name}`)
        .filter((id) => PERSONAL.test(id.split(".")[1]!) && !ALLOWED.includes(id)),
    );
    expect(suspect).toEqual([]);
  });
});
