const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { sequelize, resetDatabase, signUp } = require("./helpers");
const { Endpoint, Destination, Event, Delivery } = require("../models");

let agent;
let endpoint;
let destination;

before(async () => {
  await resetDatabase();
  agent = await signUp("replay-inactive@example.com");
  const endpointBody = (
    await agent.post("/api/v1/endpoints").send({ name: "inactive" })
  ).body;
  endpoint = await Endpoint.findOne({ where: { publicId: endpointBody.id } });
  const destinationBody = (
    await agent
      .post(`/api/v1/endpoints/${endpoint.publicId}/destinations`)
      .send({ name: "hook", url: "http://93.184.216.34/hook" })
  ).body;
  destination = await Destination.findOne({
    where: { publicId: destinationBody.id },
  });
});

after(() => sequelize.close());

test("a delivery to a switched-off or deleted destination cannot be replayed", async () => {
  const event = await Event.create({
    endpointId: endpoint.id,
    method: "POST",
    path: "/",
    headers: {},
    bodySize: 0,
    sourceIp: Buffer.from([127, 0, 0, 1]),
    receivedAt: new Date(),
  });
  const delivery = await Delivery.create({
    eventId: event.id,
    destinationId: destination.id,
    trigger: "auto",
    status: "failed",
  });
  const count = await Delivery.count();

  const off = await agent
    .patch(`/api/v1/destinations/${destination.publicId}`)
    .send({ isActive: false });
  assert.strictEqual(off.status, 200);
  const offRes = await agent
    .post(`/api/v1/deliveries/${delivery.publicId}/replay`)
    .set("Idempotency-Key", "k-off");
  assert.strictEqual(offRes.status, 422);
  assert.strictEqual(
    offRes.body.error.message,
    "The destination is switched off or deleted",
  );
  assert.strictEqual(await Delivery.count(), count);

  const on = await agent
    .patch(`/api/v1/destinations/${destination.publicId}`)
    .send({ isActive: true });
  assert.strictEqual(on.status, 200);
  const replayed = await agent
    .post(`/api/v1/deliveries/${delivery.publicId}/replay`)
    .set("Idempotency-Key", "k-off");
  assert.strictEqual(replayed.status, 202);

  const deleted = await agent.delete(
    `/api/v1/destinations/${destination.publicId}`,
  );
  assert.strictEqual(deleted.status, 204);
  const deletedRes = await agent
    .post(`/api/v1/deliveries/${delivery.publicId}/replay`)
    .set("Idempotency-Key", "k-deleted");
  assert.strictEqual(deletedRes.status, 422);
});
