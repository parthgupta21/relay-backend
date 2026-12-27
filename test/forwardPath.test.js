const { test, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert");
const { app, request, sequelize, resetDatabase, signUp } = require("./helpers");
const { startReceiver } = require("./receiver");
const { Delivery, Destination, Endpoint, Event } = require("../models");
const { processDelivery } = require("../services/delivery");
const { queue } = require("../services/queue");

let agent;
let endpoint;
let receiver;
let destination;
let destinationId;
let endpointId;

before(async () => {
  await resetDatabase();
  agent = await signUp("forward-path@example.com");
  endpoint = (await agent.post("/api/v1/endpoints").send({ name: "fwdpath" }))
    .body;
  receiver = await startReceiver();
  destination = (
    await agent
      .post(`/api/v1/endpoints/${endpoint.id}/destinations`)
      .send({ name: "base", url: `${receiver.url}/base`, forwardPath: true })
  ).body;
  destinationId = (
    await Destination.findOne({ where: { publicId: destination.id } })
  ).id;
  endpointId = (await Endpoint.findOne({ where: { publicId: endpoint.id } }))
    .id;
});

beforeEach(() => {
  receiver.requests.length = 0;
});

afterEach(() => queue.drain());

after(async () => {
  await receiver.close();
  await sequelize.close();
});

const send = (path) =>
  request(app.callback()).put(`/h/${endpoint.slug}${path}`).send({});

const processForEvent = async (eventPublicId) => {
  const event = await Event.findOne({ where: { publicId: eventPublicId } });
  const delivery = await Delivery.findOne({
    where: { eventId: event.id, destinationId },
  });
  await processDelivery(delivery.id);
  return delivery.reload();
};

test("the captured path and query are added to the destination URL", async () => {
  const sent = await send("/orders/7?x=1&y=a%20b");
  assert.strictEqual(sent.status, 200);
  const delivery = await processForEvent(sent.body.id);
  assert.strictEqual(delivery.status, "succeeded");
  assert.strictEqual(receiver.requests.length, 1);
  assert.strictEqual(receiver.requests[0].url, "/base/orders/7?x=1&y=a%20b");
});

test("a captured path that leaves the destination URL is blocked", async () => {
  const event = await Event.create({
    endpointId,
    method: "PUT",
    path: "/%2e%2e/admin",
    queryString: null,
    headers: {},
    bodySize: 0,
    sourceIp: Buffer.from([127, 0, 0, 1]),
    receivedAt: new Date(),
  });
  const delivery = await Delivery.create({
    eventId: event.id,
    destinationId,
    trigger: "manual",
    status: "pending",
    nextAttemptAt: new Date(),
  });
  await processDelivery(delivery.id);
  await delivery.reload();
  assert.strictEqual(delivery.status, "failed");
  assert.strictEqual(delivery.failureReason, "ssrf_blocked");
  assert.strictEqual(receiver.requests.length, 0);
});

test("a destination without forwardPath ignores the captured path", async () => {
  const patched = await agent
    .patch(`/api/v1/destinations/${destination.id}`)
    .send({ forwardPath: false });
  assert.strictEqual(patched.status, 200);
  assert.strictEqual(patched.body.forwardPath, false);
  const sent = await send("/orders/7?x=1&y=a%20b");
  assert.strictEqual(sent.status, 200);
  const delivery = await processForEvent(sent.body.id);
  assert.strictEqual(delivery.status, "succeeded");
  assert.strictEqual(receiver.requests.length, 1);
  assert.strictEqual(receiver.requests[0].url, "/base");
});
