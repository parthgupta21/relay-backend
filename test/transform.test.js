const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { app, request, sequelize, resetDatabase, signUp } = require("./helpers");
const { startReceiver } = require("./receiver");
const { Delivery, DeliveryAttempt, Event } = require("../models");
const { processDelivery } = require("../services/delivery");
let agent, endpoint, destination, signingSecret, receiver;
const template = {
  text: "Order {{body.id}} is {{body.status}}",
  amount: "{{body.amount}}",
  event: "{{event.id}}",
};
before(async () => {
  await resetDatabase();
  agent = await signUp("transform@example.com");
  endpoint = (await agent.post("/api/v1/endpoints").send({ name: "t" })).body;
  receiver = await startReceiver();
  const created = await agent
    .post(`/api/v1/endpoints/${endpoint.id}/destinations`)
    .send({ name: "d", url: `${receiver.url}/hook`, template });
  assert.strictEqual(created.status, 201);
  ({ id: destination, signingSecret } = created.body);
});
beforeEach(() => (receiver.requests.length = 0));
after(() => Promise.all([receiver.close(), sequelize.close()]));
const sendEvent = async (path, type, payload, headers = {}) => {
  const res = await request(app.callback())
    .post(`/h/${endpoint.slug}${path}`)
    .set({ "Content-Type": type, ...headers })
    .send(payload);
  const event = await Event.findOne({ where: { publicId: res.body.id } });
  return Delivery.findOne({ where: { eventId: event.id } });
};
const run = async (delivery) => {
  await processDelivery(delivery.id);
  await delivery.reload();
  assert.strictEqual(delivery.status, "succeeded");
};
const create = (value) =>
  agent
    .post(`/api/v1/endpoints/${endpoint.id}/destinations`)
    .send({ name: "bad", url: `${receiver.url}/hook`, template: value });
test("JSON event is sent as the filled template, typed and signed", async () => {
  const delivery = await sendEvent(
    "/json",
    "application/vnd.test+json",
    '{"id":7,"status":"paid","amount":12.5}',
    { "Content-Encoding": "gzip" },
  );
  await run(delivery);
  assert.strictEqual(receiver.requests.length, 1);
  const received = receiver.requests[0];
  assert.deepStrictEqual(JSON.parse(received.body), {
    text: "Order 7 is paid",
    amount: 12.5,
    event: received.headers["x-relay-event-id"],
  });
  assert.strictEqual(received.headers["content-type"], "application/json");
  assert.strictEqual(received.headers["content-encoding"], undefined);
  assert.strictEqual(+received.headers["content-length"], received.body.length);
  const [t, v1] = received.headers["x-relay-signature"].split(",");
  const hmac = crypto.createHmac("sha256", signingSecret);
  const signed = hmac.update(`${t.slice(2)}.`).update(received.body);
  assert.strictEqual(v1.slice(3), signed.digest("hex"));
});
test("a text/plain event is unchanged", async () => {
  const delivery = await sendEvent("/text", "text/plain", "hello {{body.id}}");
  await run(delivery);
  const received = receiver.requests[0];
  assert.strictEqual(received.body.toString(), "hello {{body.id}}");
  assert.strictEqual(received.headers["content-type"], "text/plain");
});
test("PATCH template null sends the JSON event unchanged", async () => {
  const res = await agent
    .patch(`/api/v1/destinations/${destination}`)
    .send({ template: null });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.template, null);
  const raw = '{ "id": 7, "status": "paid" }';
  const delivery = await sendEvent("/raw", "application/vnd.test+json", raw);
  await run(delivery);
  const received = receiver.requests[0];
  assert.strictEqual(received.body.toString(), raw);
  assert.strictEqual(
    received.headers["content-type"],
    "application/vnd.test+json",
  );
});
test("invalid templates are rejected with 422", async () => {
  let deep = "x";
  for (let i = 0; i < 21; i++) deep = { a: deep };
  const cases = [
    ["text"],
    [{ a: "{{env.SECRET}}" }, "Unknown placeholder {{env.SECRET}}"],
    [{ a: "{{method}} ".repeat(31) }, "At most 30 placeholders"],
    [{ a: "x".repeat(10001) }, "At most 10,000 characters"],
    [deep, "At most 20 levels"],
  ];
  for (const [value, message] of cases) {
    const res = await create(value);
    assert.strictEqual(res.status, 422);
    assert.strictEqual(res.body.error.code, "VALIDATION_FAILED");
    if (message) assert.strictEqual(res.body.error.details[0].message, message);
  }
});
test("a template nested 20,000 levels is rejected with 422", async () => {
  const payload = `{"name":"bad","url":"${receiver.url}/hook","template":${"[".repeat(20000)}${"]".repeat(20000)}}`;
  const res = await agent
    .post(`/api/v1/endpoints/${endpoint.id}/destinations`)
    .set("Content-Type", "application/json")
    .send(payload);
  assert.strictEqual(res.status, 422);
});
test("a filled body over 1 MB fails the delivery without calling the receiver", async () => {
  const patched = await agent
    .patch(`/api/v1/destinations/${destination}`)
    .send({ template: Array(30).fill("{{body}}") });
  assert.strictEqual(patched.status, 200);
  const delivery = await sendEvent(
    "/large",
    "application/json",
    JSON.stringify({ value: "a".repeat(100 * 1024) }),
  );
  await processDelivery(delivery.id);
  await delivery.reload();
  const attempt = await DeliveryAttempt.findOne({
    where: { deliveryId: delivery.id },
  });
  assert.strictEqual(delivery.status, "failed");
  assert.strictEqual(delivery.failureReason, "non_retryable");
  assert.strictEqual(delivery.attemptCount, 1);
  assert.strictEqual(attempt.outcome, "blocked");
  assert.strictEqual(
    attempt.errorMessage,
    "The transformed body is larger than 1 MB",
  );
  assert.strictEqual(receiver.requests.length, 0);
});
