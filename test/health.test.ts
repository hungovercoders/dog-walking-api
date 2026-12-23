import { describe, expect, it, vi } from "vitest";
import app from "../src/index";

function get(path: string, all: () => Promise<unknown>) {
  const env = { AUTH_MODE: "clerk", DB: { prepare: () => ({ all }) } };
  return app.fetch(new Request(`http://api.test${path}`) as never, env as never, {} as never);
}

describe("health endpoints", () => {
  it("/readyz is 200 when the database answers", async () => {
    expect((await get("/readyz", async () => ({ results: [] }))).status).toBe(200);
  });

  it("/readyz is 503 when the database does not, while /healthz stays 200", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const down = async () => {
      throw new Error("D1 is down");
    };
    const ready = await get("/readyz", down);
    expect(ready.status).toBe(503);
    expect(await ready.json()).toMatchObject({ error_code: "database_unavailable" });
    expect((await get("/healthz", down)).status).toBe(200);
    error.mockRestore();
  });
});
