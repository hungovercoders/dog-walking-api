import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import type { Database } from "../src/db";
import * as schema from "../src/db/schema";

/** A real SQLite database with this repo's migrations applied, through
 * drizzle's proxy driver over node:sqlite. */
export function testDatabase() {
  const sqlite = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    for (const stmt of readFileSync(new URL(file, dir), "utf8").split("--> statement-breakpoint")) {
      if (stmt.trim()) sqlite.exec(stmt);
    }
  }
  const db = drizzle(async (sql, params, method) => {
    const stmt = sqlite.prepare(sql);
    stmt.setReturnArrays(true);
    if (method === "run") {
      stmt.run(...(params as never[]));
      return { rows: [] };
    }
    const rows = stmt.all(...(params as never[])) as unknown as unknown[][];
    return { rows: method === "get" ? (rows[0] ?? []) : rows } as { rows: never };
  }, { schema });

  return { sqlite, db: db as unknown as Database };
}
