import { afterAll, expect, test, vi } from "vitest";

process.env.DB_PATH = ":memory:";

afterAll(async () => (await import("@/lib/server/db")).closeDbForTests());

test("a reloaded module migrates the connection it inherits", async () => {
  const columns = (db: import("node:sqlite").DatabaseSync) => db.prepare("PRAGMA table_info(strategies)").all().map((c) => c.name);
  const before = (await import("@/lib/server/db")).getDb();
  before.exec("ALTER TABLE strategies DROP COLUMN state_cleared_at"); // a schema from before the column

  vi.resetModules(); // what a hot reload does: new module, same connection on globalThis
  const after = (await import("@/lib/server/db")).getDb();

  expect(after).toBe(before);
  expect(columns(after)).toContain("state_cleared_at");
});
