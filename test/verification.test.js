const { test, before, after } = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const { app, request, sequelize, resetDatabase, signUp } = require("./helpers");
const { Endpoint, Event } = require("../models");
const { decryptSecret } = require("../utils/secretBox");

const API = "/api/v1/endpoints";
const SECRET = "whsec_verification_test";
const payload = '{"ok":true}';

let agent;
let endpoint;
let endpointId;

const hook = () => request(app.callback());
const github = (body, key = SECRET) =>
  `sha256=${crypto.createHmac("sha256", key).update(body).digest("hex")}`;

before(async () => {
  await resetDatabase();
  agent = await signUp("verification@example.com");
});
after(() => sequelize.close());

test("github verification rejects unsigned and null clears it", async () => {
  const created = await agent
    .post(API)
    .send({ name: "Signed", verification: { type: "github", secret: SECRET } });
  assert.strictEqual(created.status, 201);
  endpoint = created.body;
  endpointId = endpoint.id;
  assert.deepStrictEqual(endpoint.verification, { type: "github" });
  assert.ok(!JSON.stringify(endpoint).includes("verificationSecret"));
  assert.ok(!JSON.stringify(endpoint).includes('"secret"'));
  assert.ok(!JSON.stringify(endpoint).includes(SECRET));
  const stored = await Endpoint.findOne({ where: { publicId: endpoint.id } });
  assert.ok(!stored.verificationSecret.equals(Buffer.from(SECRET)));
  assert.strictEqual(decryptSecret(stored.verificationSecret), SECRET);

  const signed = await hook()
    .post(`/h/${endpoint.slug}`)
    .set("Content-Type", "application/json")
    .set("X-Hub-Signature-256", github(payload))
    .send(payload);
  assert.strictEqual(signed.status, 200);

  const before = await Event.count();
  const refused = await hook().post(`/h/${endpoint.slug}`).send(payload);
  assert.strictEqual(refused.status, 401);
  assert.strictEqual(refused.body.error.code, "INVALID_SIGNATURE");
  assert.strictEqual(await Event.count(), before);
  const detail = await agent.get(`${API}/${endpoint.id}`);
  assert.ok(detail.body.lastRefusedAt);

  const cleared = await agent
    .patch(`${API}/${endpoint.id}`)
    .send({ verification: null });
  assert.strictEqual(cleared.status, 200);
  assert.strictEqual(cleared.body.verification, null);
  assert.strictEqual(cleared.body.lastRefusedAt, null);
  const open = await hook().post(`/h/${endpoint.slug}`).send(payload);
  assert.strictEqual(open.status, 200);

  const patched = await agent.patch(`${API}/${endpoint.id}`).send({
    verification: {
      type: "hmac",
      secret: SECRET,
      header: "X-My-Sig",
      encoding: "base64",
      prefix: "v1=",
    },
  });
  assert.strictEqual(patched.status, 200);
  assert.deepStrictEqual(patched.body.verification, {
    type: "hmac",
    header: "x-my-sig",
    encoding: "base64",
    prefix: "v1=",
  });
  const digest = crypto
    .createHmac("sha256", SECRET)
    .update(payload)
    .digest("base64");
  const hmacRes = await hook()
    .post(`/h/${endpoint.slug}`)
    .set("X-My-Sig", `v1=${digest}`)
    .send(payload);
  assert.strictEqual(hmacRes.status, 200);
});

test("verification validation rejects bad configurations", async () => {
  const created = await agent.post(API).send({ name: "Validation" });
  assert.strictEqual(created.status, 201);
  const bad = [
    { type: "unknown", secret: SECRET },
    { type: "github", secret: "short" },
    { type: "hmac", secret: SECRET, encoding: "hex" },
    { type: "hmac", secret: SECRET, header: "cookie", encoding: "hex" },
    { type: "github", secret: SECRET, extra: true },
  ];
  for (const verification of bad) {
    const res = await agent
      .patch(`${API}/${created.body.id}`)
      .send({ verification });
    assert.strictEqual(res.status, 422);
    assert.strictEqual(res.body.error.code, "VALIDATION_FAILED");
  }
});

test("another workspace cannot change verification", async () => {
  const other = await signUp("other-verification@example.com");
  const res = await other
    .patch(`${API}/${endpointId}`)
    .send({ verification: null });
  assert.strictEqual(res.status, 404);
});
