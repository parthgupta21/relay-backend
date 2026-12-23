const { test, before, after } = require("node:test");
const crypto = require("node:crypto");
const { once } = require("node:events");
const assert = require("node:assert");
const { sequelize, resetDatabase } = require("./helpers");
const idempotency = require("../middleware/idempotency");
const { connection } = require("../services/queue");

before(async () => {
  await resetDatabase();
  if (connection.status !== "ready") await once(connection, "ready");
});
after(() => sequelize.close());

test("a key is held for two minutes until its response is stored", async () => {
  const value = crypto.randomUUID();
  const name = `test:idem:idem-test:${value}`;
  const ctx = {
    get: () => value,
    state: { workspace: { id: "idem-test" } },
    method: "POST",
    path: "/x",
    request: { body: {} },
    status: 202,
    body: { ok: true },
  };
  let reservedTtl;
  await idempotency(ctx, async () => {
    reservedTtl = await connection.ttl(name);
  });
  assert.ok(reservedTtl > 0 && reservedTtl <= 120);
  assert.ok((await connection.ttl(name)) > 86000);
  await connection.del(name);
});
