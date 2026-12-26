const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { sequelize, resetDatabase, signUp, waitForEmail } = require("./helpers");
const { startReceiver } = require("./receiver");
const { Delivery, Destination, Endpoint, Event } = require("../models");
const { processDelivery } = require("../services/delivery");

const EMAIL = "health@example.com";
const SUBJECT = "A RELAY destination is failing";
const MAILPIT = process.env.MAILPIT_API;

let agent;
let endpoint;
let event;
let destination;
let receiver;

const set = (fields) => destination.update(fields);
const hookUrl = (path) => `${receiver.url}${path}`;
const ago = (minutes) => new Date(Date.now() - minutes * 60000);

before(async () => {
  await resetDatabase();
  receiver = await startReceiver();
  agent = await signUp(EMAIL);
  endpoint = (await agent.post("/api/v1/endpoints").send({ name: "health" }))
    .body;
  const stored = await Endpoint.findOne({ where: { publicId: endpoint.id } });
  event = await Event.create({
    endpointId: stored.id,
    method: "POST",
    path: "/",
    headers: {},
    bodySize: 0,
    sourceIp: Buffer.from([127, 0, 0, 1]),
    receivedAt: new Date(),
  });
  destination = await Destination.create({
    endpointId: stored.id,
    name: "orders",
    url: hookUrl("/bad"),
    signingSecret: Destination.encryptSecret("whsec_test"),
  });
});
after(async () => {
  await receiver.close();
  await sequelize.close();
});

const makeDelivery = () =>
  Delivery.create({
    eventId: event.id,
    destinationId: destination.id,
    trigger: "manual",
    status: "pending",
  });
const alertCount = async () =>
  (await (await fetch(`${MAILPIT}/messages`)).json()).messages.length;

test("a first failure marks the destination, a success clears it", async () => {
  await processDelivery((await makeDelivery()).id);
  await destination.reload();
  assert.ok(destination.failingSince && destination.alertedAt === null);
  await set({ url: hookUrl("/ok") });
  await processDelivery((await makeDelivery()).id);
  await destination.reload();
  assert.ok(!destination.failingSince && destination.alertedAt === null);
});
test("an hour of failures sends one email, however many deliveries fail", async () => {
  const since = ago(61);
  await set({ url: hookUrl("/bad"), failingSince: since });
  const all = await Promise.all(Array.from({ length: 5 }, makeDelivery));
  await Promise.all(all.map((delivery) => processDelivery(delivery.id)));
  const text = await waitForEmail(EMAIL, SUBJECT);
  assert.ok(text.includes('"orders"') && text.includes('"health"'));
  assert.ok(text.includes(since.toISOString()));
  assert.strictEqual(await alertCount(), 0);
  assert.ok((await destination.reload()).alertedAt instanceof Date);
});
test("no email before an hour of failures", async () => {
  await set({ url: hookUrl("/bad"), failingSince: ago(59), alertedAt: null });
  await processDelivery((await makeDelivery()).id);
  assert.strictEqual(await alertCount(), 0);
  assert.strictEqual((await destination.reload()).alertedAt, null);
});
test("a success re-arms the alert", async () => {
  await set({ url: hookUrl("/ok") });
  await set({ failingSince: ago(120), alertedAt: new Date() });
  await processDelivery((await makeDelivery()).id);
  await destination.reload();
  assert.ok(!destination.failingSince && destination.alertedAt === null);
  await set({ url: hookUrl("/bad"), failingSince: ago(61) });
  await processDelivery((await makeDelivery()).id);
  await waitForEmail(EMAIL, SUBJECT);
  assert.ok((await destination.reload()).alertedAt instanceof Date);
});
test("the API shows failingSince and never alertedAt", async () => {
  const since = ago(61);
  await set({ failingSince: since, alertedAt: new Date() });
  const { body } = await agent.get(
    `/api/v1/endpoints/${endpoint.id}/destinations`,
  );
  assert.strictEqual(body[0].failingSince, since.toISOString());
  assert.strictEqual("alertedAt" in body[0], false);
});
