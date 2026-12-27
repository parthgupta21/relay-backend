const { test, before, after, afterEach } = require("node:test");
const assert = require("node:assert");
const { app, request, sequelize, resetDatabase, signUp } = require("./helpers");
const { Delivery } = require("../models");
const { queue } = require("../services/queue");

const URL_OK = "http://93.184.216.34/hook";

let agent;
let endpoint;
let paid;
let filteredDeliveryId;

const send = (slug, body) =>
  request(app.callback())
    .post(`/h/${slug}`)
    .set("Content-Type", "application/json")
    .send(body);
const statusesByDestination = (deliveries) =>
  Object.fromEntries(
    deliveries.map(({ destinationName, status }) => [destinationName, status]),
  );

before(async () => {
  await resetDatabase();
  agent = await signUp("filter-capture@example.com");
  endpoint = (await agent.post("/api/v1/endpoints").send({ name: "filter" }))
    .body;
  const create = (body) =>
    agent.post(`/api/v1/endpoints/${endpoint.id}/destinations`).send(body);
  assert.strictEqual((await create({ name: "all", url: URL_OK })).status, 201);
  const created = await create({
    name: "paid",
    url: URL_OK,
    filter: [{ field: "body.type", op: "equals", value: "payment.captured" }],
  });
  assert.strictEqual(created.status, 201);
  paid = created.body;
});
after(() => sequelize.close());
afterEach(() => queue.drain());

test("an event that does not match is stored as filtered and not queued", async () => {
  const sent = await send(endpoint.slug, { type: "refund" });
  assert.strictEqual(sent.status, 200);
  const detail = await agent.get(`/api/v1/events/${sent.body.id}`);
  assert.strictEqual(detail.status, 200);
  assert.strictEqual(detail.body.deliveries.length, 2);
  const all = detail.body.deliveries.find(
    ({ destinationName }) => destinationName === "all",
  );
  const filtered = detail.body.deliveries.find(
    ({ destinationName }) => destinationName === "paid",
  );
  assert.strictEqual(all.status, "pending");
  assert.strictEqual(filtered.status, "filtered");
  assert.strictEqual(filtered.attemptCount, 0);
  assert.strictEqual(filtered.nextAttemptAt, null);
  assert.ok(filtered.completedAt);
  filteredDeliveryId = filtered.id;
  const rows = await Delivery.findAll({
    where: { publicId: [all.id, filtered.id] },
  });
  const idOf = (publicId) => rows.find((row) => row.publicId === publicId).id;
  assert.ok(await queue.getJob(`d${idOf(all.id)}-a1`));
  assert.ok(!(await queue.getJob(`d${idOf(filtered.id)}-a1`)));
});

test("a matching event is delivered", async () => {
  const sent = await send(endpoint.slug, { type: "payment.captured" });
  assert.strictEqual(sent.status, 200);
  const detail = await agent.get(`/api/v1/events/${sent.body.id}`);
  assert.deepStrictEqual(statusesByDestination(detail.body.deliveries), {
    all: "pending",
    paid: "pending",
  });
});

test("a filtered delivery can be replayed by hand", async () => {
  const res = await agent
    .post(`/api/v1/deliveries/${filteredDeliveryId}/replay`)
    .set("Idempotency-Key", "replay-filtered");
  assert.strictEqual(res.status, 202);
  assert.strictEqual(res.body.delivery.status, "pending");
  assert.strictEqual(res.body.delivery.trigger, "manual");
});

test("replay-missed skips filtered events", async () => {
  const sent = await send(endpoint.slug, { type: "refund" });
  assert.strictEqual(sent.status, 200);
  const res = await agent
    .post(`/api/v1/destinations/${paid.id}/replay-missed`)
    .set("Idempotency-Key", "replay-missed-filtered");
  assert.strictEqual(res.status, 202);
  const detail = await agent.get(`/api/v1/events/${sent.body.id}`);
  assert.strictEqual(detail.body.deliveries.length, 2);
  assert.deepStrictEqual(statusesByDestination(detail.body.deliveries), {
    all: "pending",
    paid: "filtered",
  });
});
