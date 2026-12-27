const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { app, request, sequelize, resetDatabase, signUp } = require("./helpers");
const { Delivery } = require("../models");

let agent;
let endpoint;

const send = (slug) => request(app.callback()).post(`/h/${slug}`);

before(async () => {
  await resetDatabase();
  agent = await signUp("ingest-safety@example.com");
  endpoint = (await agent.post("/api/v1/endpoints").send({ name: "safety" }))
    .body;
});
after(() => sequelize.close());

test("event carrying x-relay-delivery-id is stored without deliveries", async () => {
  const created = await agent
    .post(`/api/v1/endpoints/${endpoint.id}/destinations`)
    .send({ name: "fan", url: "http://93.184.216.34/hook" });
  assert.strictEqual(created.status, 201);

  const normal = await send(endpoint.slug).send("a");
  assert.strictEqual(await Delivery.count(), 1);

  const looped = await send(endpoint.slug)
    .set("X-Relay-Delivery-Id", "dlv_loop")
    .send("a");
  assert.strictEqual(looped.status, 200);
  assert.strictEqual(
    (await agent.get(`/api/v1/events/${looped.body.id}`)).status,
    200,
  );
  assert.strictEqual(await Delivery.count(), 1);
  assert.notStrictEqual(looped.body.id, normal.body.id);
});

test("destination pointing at the RELAY ingest host is rejected", async () => {
  const res = await agent
    .post(`/api/v1/endpoints/${endpoint.id}/destinations`)
    .send({
      name: "loop",
      url: `${process.env.HOOKS_BASE_URL}/h/${endpoint.slug}`,
    });
  assert.strictEqual(res.status, 422);
  assert.strictEqual(res.body.error.code, "VALIDATION_FAILED");
  assert.strictEqual(
    res.body.error.details[0].message,
    "Destination cannot be a RELAY ingest URL",
  );
});

test("stored headers redact credentials and keep the rest", async () => {
  const res = await send(endpoint.slug)
    .set("Authorization", "Bearer secret")
    .set("Proxy-Authorization", "Basic secret")
    .set("Cookie", "sid=secret")
    .set("X-Custom", "kept")
    .send("a");
  const { headers } = (await agent.get(`/api/v1/events/${res.body.id}`)).body;
  assert.strictEqual(headers.authorization, "[redacted]");
  assert.strictEqual(headers["proxy-authorization"], "[redacted]");
  assert.strictEqual(headers.cookie, "[redacted]");
  assert.strictEqual(headers["x-custom"], "kept");
});

test("JSON nested past the database depth limit is stored with bodyJson null", async () => {
  const bodyJsonFor = async (depth) => {
    const res = await send(endpoint.slug)
      .set("Content-Type", "application/json")
      .send("[".repeat(depth) + "]".repeat(depth));
    assert.strictEqual(res.status, 200);
    return (await agent.get(`/api/v1/events/${res.body.id}`)).body.bodyJson;
  };
  assert.notStrictEqual(await bodyJsonFor(100), null);
  assert.strictEqual(await bodyJsonFor(101), null);
  assert.strictEqual(await bodyJsonFor(5000), null);
});

test("JSON the database refuses is stored with bodyJson null", async () => {
  const eventFor = async (text) => {
    const res = await send(endpoint.slug)
      .set("Content-Type", "application/json")
      .send(text);
    assert.strictEqual(res.status, 200);
    return (await agent.get(`/api/v1/events/${res.body.id}`)).body;
  };

  for (const text of [
    '{"a":"\\ud800"}',
    '{"a":[{"b":"x\\udc00"}]}',
    '{"\\ud800":1}',
    JSON.stringify({ ["k".repeat(65536)]: 1 }),
  ]) {
    const event = await eventFor(text);
    assert.strictEqual(event.bodyJson, null);
    assert.strictEqual(event.body, Buffer.from(text).toString("base64"));
  }

  const emoji = await eventFor('{"a":"\\ud83d\\ude00"}');
  assert.deepStrictEqual(emoji.bodyJson, { a: "\u{1F600}" });

  const wide = await eventFor(JSON.stringify({ ["k".repeat(65535)]: 1 }));
  assert.notStrictEqual(wide.bodyJson, null);
});

test("an impossible duplicate-check header name is refused", async () => {
  for (const idempotencyHeader of [
    "x id",
    "x:id",
    "x\u00e9",
    "",
    "constructor",
    "__proto__",
  ]) {
    const created = await agent
      .post("/api/v1/endpoints")
      .send({ name: "h", idempotencyHeader });
    assert.strictEqual(created.status, 422);
    assert.strictEqual(
      created.body.error.details[0].path,
      "body.idempotencyHeader",
    );
    const patched = await agent
      .patch(`/api/v1/endpoints/${endpoint.id}`)
      .send({ idempotencyHeader });
    assert.strictEqual(patched.status, 422);
  }

  const accepted = await agent
    .patch(`/api/v1/endpoints/${endpoint.id}`)
    .send({ idempotencyHeader: " X-Id_1.a " });
  assert.strictEqual(accepted.status, 200);
  assert.strictEqual(accepted.body.idempotencyHeader, "x-id_1.a");

  const cleared = await agent
    .patch(`/api/v1/endpoints/${endpoint.id}`)
    .send({ idempotencyHeader: null });
  assert.strictEqual(cleared.status, 200);
  assert.strictEqual(cleared.body.idempotencyHeader, null);
});
