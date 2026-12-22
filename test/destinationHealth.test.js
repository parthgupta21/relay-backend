const { test, before, after } = require("node:test");
const http = require("http");
const assert = require("node:assert");
const { sequelize, resetDatabase, signUp, waitForEmail } = require("./helpers");
const { startReceiver } = require("./receiver");
const { Delivery, Destination, Endpoint, Event } = require("../models");
const { processDelivery } = require("../services/delivery");

const EMAIL = "health@example.com";
const SUBJECT = "A RELAY destination is failing";
const PAUSED_SUBJECT = "A RELAY destination was paused";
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
test("two days of failures pause the destination and send one email", async () => {
  await set({
    url: hookUrl("/bad"),
    isActive: true,
    failingSince: ago(49 * 60),
    alertedAt: ago(25 * 60),
  });
  const all = await Promise.all(Array.from({ length: 5 }, makeDelivery));
  await Promise.all(all.map((delivery) => processDelivery(delivery.id)));
  await waitForEmail(EMAIL, PAUSED_SUBJECT);
  assert.strictEqual((await destination.reload()).isActive, false);
  assert.strictEqual(await alertCount(), 0);
});
test("a long-failing destination is warned before it is paused", async () => {
  await set({
    url: hookUrl("/bad"),
    isActive: true,
    failingSince: ago(10 * 24 * 60),
    alertedAt: null,
  });
  await processDelivery((await makeDelivery()).id);
  await waitForEmail(EMAIL, SUBJECT);
  await destination.reload();
  assert.strictEqual(destination.isActive, true);
  assert.ok(destination.alertedAt instanceof Date);
  assert.strictEqual(await alertCount(), 0);
});
test("a destination failing for under two days stays active", async () => {
  await set({
    url: hookUrl("/bad"),
    isActive: true,
    failingSince: ago(47 * 60),
    alertedAt: new Date(),
  });
  await processDelivery((await makeDelivery()).id);
  assert.strictEqual((await destination.reload()).isActive, true);
  assert.strictEqual(await alertCount(), 0);
});
test("turning a paused destination back on gives it a fresh start", async () => {
  const since = ago(49 * 60);
  await set({
    url: hookUrl("/bad"),
    isActive: false,
    failingSince: since,
    alertedAt: new Date(),
  });
  const { body } = await agent
    .patch(`/api/v1/destinations/${destination.publicId}`)
    .send({ isActive: true });
  assert.strictEqual(body.failingSince, null);
  await destination.reload();
  assert.strictEqual(destination.alertedAt, null);
  await processDelivery((await makeDelivery()).id);
  await destination.reload();
  assert.strictEqual(destination.isActive, true);
  assert.ok(destination.failingSince.getTime() > since.getTime());
});
test("a PATCH that does not turn it back on keeps failingSince", async () => {
  const since = ago(30);
  await set({
    isActive: true,
    failingSince: since,
    alertedAt: new Date(),
  });
  const { body } = await agent
    .patch(`/api/v1/destinations/${destination.publicId}`)
    .send({ name: "orders-renamed" });
  assert.strictEqual(body.failingSince, since.toISOString());
});
test("a success that overlaps the first failure still clears it", async () => {
  const server = http.createServer(async (req, res) => {
    req.resume();
    await Destination.update(
      { failingSince: new Date() },
      { where: { id: destination.id } },
    );
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await set({
      url: `http://127.0.0.1:${server.address().port}`,
      isActive: true,
      failingSince: null,
      alertedAt: null,
    });
    await processDelivery((await makeDelivery()).id);
    await destination.reload();
    assert.strictEqual(destination.failingSince, null);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
