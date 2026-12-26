const { test, before, after, afterEach } = require("node:test");
const assert = require("node:assert");
const { sequelize, resetDatabase, signUp, PASSWORD } = require("./helpers");
const {
  Workspace,
  Endpoint,
  Destination,
  Event,
  Delivery,
} = require("../models");
const queue = require("../services/queue");

let alice;
let bob;
let endpoint;
let destination;

const makeEvent = (fields = {}) =>
  Event.create({
    endpointId: endpoint.id,
    method: "POST",
    path: "/",
    headers: {},
    bodySize: 0,
    sourceIp: Buffer.from([127, 0, 0, 1]),
    receivedAt: new Date(),
    ...fields,
  });

const makeDelivery = (event, status, trigger = "auto") =>
  Delivery.create({
    eventId: event.id,
    destinationId: destination.id,
    trigger,
    status,
  });

const replayMissed = (agent, id, key = "k-1") => {
  const req = agent.post(`/api/v1/destinations/${id}/replay-missed`);
  return key ? req.set("Idempotency-Key", key) : req;
};

const manualDeliveries = () =>
  Delivery.findAll({
    where: {
      destinationId: destination.id,
      trigger: "manual",
      status: "pending",
    },
    order: [["eventId", "ASC"]],
  });

before(async () => {
  await resetDatabase();
  alice = await signUp("alice-missed@example.com");
  bob = await signUp("bob-missed@example.com");
  const endpointBody = (
    await alice.post("/api/v1/endpoints").send({ name: "missed" })
  ).body;
  endpoint = await Endpoint.findOne({ where: { publicId: endpointBody.id } });
  destination = await Destination.create({
    endpointId: endpoint.id,
    name: "d",
    url: "http://127.0.0.1:4321/hook",
    signingSecret: Destination.encryptSecret("whsec_test"),
  });
});

after(() => sequelize.close());
afterEach(() => queue.queue.drain());

test("replays failed and never-delivered events, not delivered or pending ones", async () => {
  const succeeded = await makeEvent();
  const pending = await makeEvent();
  const failed = await makeEvent();
  const none = await makeEvent();
  const mixed = await makeEvent();
  await makeDelivery(succeeded, "succeeded");
  await makeDelivery(pending, "pending");
  await makeDelivery(failed, "failed");
  await makeDelivery(mixed, "failed");
  await makeDelivery(mixed, "succeeded", "manual");

  const res = await replayMissed(alice, destination.publicId, "k-first");
  assert.strictEqual(res.status, 202);
  assert.deepStrictEqual(res.body, { replayed: 2, hasMore: false });
  const manual = await manualDeliveries();
  assert.deepStrictEqual(
    manual.map(({ eventId }) => eventId),
    [failed.id, none.id],
  );
});

test("a second call replays nothing", async () => {
  const res = await replayMissed(alice, destination.publicId, "k-second");
  assert.strictEqual(res.status, 202);
  assert.deepStrictEqual(res.body, { replayed: 0, hasMore: false });
  assert.strictEqual((await manualDeliveries()).length, 2);
});

test("two calls at once create each delivery once", async () => {
  const events = await Promise.all([makeEvent(), makeEvent(), makeEvent()]);
  const [a, b] = await Promise.all([
    replayMissed(alice, destination.publicId, "k-race-a"),
    replayMissed(alice, destination.publicId, "k-race-b"),
  ]);
  assert.strictEqual(a.status, 202);
  assert.strictEqual(b.status, 202);
  assert.strictEqual(a.body.replayed + b.body.replayed, events.length);
  const ids = (await manualDeliveries()).map(({ eventId }) => eventId);
  for (const event of events)
    assert.strictEqual(ids.filter((id) => id === event.id).length, 1);
});

test("events from before the destination and loop-guarded events are skipped", async () => {
  const old = await makeEvent({
    receivedAt: new Date(destination.createdAt.getTime() - 60000),
  });
  const looped = await makeEvent({
    headers: { "x-relay-delivery-id": "dlv_x" },
  });
  const res = await replayMissed(alice, destination.publicId, "k-skip");
  assert.strictEqual(res.status, 202);
  assert.deepStrictEqual(res.body, { replayed: 0, hasMore: false });
  const ids = (await manualDeliveries()).map(({ eventId }) => eventId);
  assert.ok(!ids.includes(old.id) && !ids.includes(looped.id));
});

test("a paused destination is 422, another workspace is 404, an unverified user is 403, a missing Idempotency-Key is 422", async () => {
  const paused = await Destination.create({
    endpointId: endpoint.id,
    name: "paused",
    url: "http://127.0.0.1:4321/hook",
    signingSecret: Destination.encryptSecret("whsec_test"),
    isActive: false,
  });
  const pausedRes = await replayMissed(alice, paused.publicId, "k-paused");
  assert.strictEqual(pausedRes.status, 422);
  assert.strictEqual(pausedRes.body.error.code, "VALIDATION_FAILED");
  assert.strictEqual(
    pausedRes.body.error.message,
    "Turn the destination on before replaying",
  );

  const foreign = await replayMissed(bob, destination.publicId, "k-foreign");
  assert.strictEqual(foreign.status, 404);

  const carol = await signUp("carol-missed@example.com", { verify: false });
  await carol.post("/api/v1/auth/login").send({
    email: "carol-missed@example.com",
    password: PASSWORD,
  });
  const unverified = await replayMissed(carol, destination.publicId, "k-carol");
  assert.strictEqual(unverified.status, 403);
  assert.strictEqual(unverified.body.error.code, "EMAIL_NOT_VERIFIED");

  const missing = await replayMissed(alice, destination.publicId, null);
  assert.strictEqual(missing.status, 422);
  assert.strictEqual(missing.body.error.code, "VALIDATION_FAILED");
});

test("over the hourly limit is 429, creates nothing and uses no quota", async () => {
  await makeEvent();
  const workspace = await Workspace.findOne({ order: [["id", "ASC"]] });
  const hour = new Date().toISOString().slice(0, 13).replace(/\D/g, "");
  const key = `missed-replays:${workspace.id}:${hour}`;
  await queue.connection.set(key, 5000);
  const count = await Delivery.count();
  const res = await replayMissed(alice, destination.publicId, "k-limit");
  assert.strictEqual(res.status, 429);
  assert.strictEqual(res.body.error.code, "RATE_LIMITED");
  assert.strictEqual(await Delivery.count(), count);
  assert.strictEqual(await queue.connection.get(key), "5000");
  await queue.connection.del(key);
});
