const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { sequelize, resetDatabase, signUp } = require("./helpers");
const { Destination } = require("../models");

const URL_OK = "http://93.184.216.34/hook";

let agent;
let endpoint;

before(async () => {
  await resetDatabase();
  agent = await signUp("dest@example.com");
  endpoint = (await agent.post("/api/v1/endpoints").send({ name: "e" })).body;
});
after(() => sequelize.close());

const list = () => agent.get(`/api/v1/endpoints/${endpoint.id}/destinations`);
const create = (body) =>
  agent.post(`/api/v1/endpoints/${endpoint.id}/destinations`).send(body);

test("destination CRUD, secret only on create and rotate", async () => {
  const created = await create({
    name: "primary",
    url: URL_OK,
    customHeaders: { "X-Token": "abc" },
    timeoutMs: 5000,
  });
  assert.strictEqual(created.status, 201);
  const { signingSecret, ...destination } = created.body;
  assert.match(destination.id, /^dst_/);
  assert.match(signingSecret, /^whsec_[\w-]{43}$/);
  assert.deepStrictEqual(
    { ...destination, id: undefined, createdAt: undefined },
    {
      id: undefined,
      name: "primary",
      url: URL_OK,
      customHeaders: { "X-Token": "abc" },
      filter: null,
      forwardPath: false,
      template: null,
      timeoutMs: 5000,
      maxAttempts: 16,
      isActive: true,
      failingSince: null,
      createdAt: undefined,
    },
  );

  const stored = await Destination.findOne({
    where: { publicId: destination.id },
  });
  assert.ok(!stored.signingSecret.includes(signingSecret));
  assert.strictEqual(stored.decryptSecret(), signingSecret);

  const listed = await list();
  assert.strictEqual(listed.body.length, 1);
  assert.strictEqual(listed.body[0].signingSecret, undefined);

  const patched = await agent
    .patch(`/api/v1/destinations/${destination.id}`)
    .send({ name: "renamed", isActive: false, timeoutMs: 2000 });
  assert.strictEqual(patched.status, 200);
  assert.strictEqual(patched.body.name, "renamed");
  assert.strictEqual(patched.body.isActive, false);
  assert.strictEqual(patched.body.signingSecret, undefined);

  const rotated = await agent.post(
    `/api/v1/destinations/${destination.id}/rotate-secret`,
  );
  assert.strictEqual(rotated.status, 200);
  assert.strictEqual(rotated.body.id, destination.id);
  assert.notStrictEqual(rotated.body.signingSecret, signingSecret);
  await stored.reload();
  assert.strictEqual(stored.decryptSecret(), rotated.body.signingSecret);

  const deleted = await agent.delete(`/api/v1/destinations/${destination.id}`);
  assert.strictEqual(deleted.status, 204);
  assert.deepStrictEqual((await list()).body, []);
  const gone = await agent
    .patch(`/api/v1/destinations/${destination.id}`)
    .send({ name: "x" });
  assert.strictEqual(gone.status, 404);
  assert.ok(
    await Destination.findOne({
      where: { publicId: destination.id },
      paranoid: false,
    }),
  );
});

test("validation and SSRF rejection on create", async () => {
  assert.strictEqual((await create({ name: "x" })).status, 422);
  assert.strictEqual(
    (await create({ name: "x", url: URL_OK, timeoutMs: 500 })).status,
    422,
  );
  const blocked = await create({
    name: "x",
    url: "http://169.254.169.254/latest",
  });
  assert.strictEqual(blocked.status, 422);
  assert.strictEqual(blocked.body.error.code, "VALIDATION_FAILED");
  assert.strictEqual(
    blocked.body.error.message,
    "Destination URL is not allowed",
  );
  assert.strictEqual(blocked.body.error.details[0].path, "body.url");
  const unresolvable = await create({
    name: "x",
    url: "http://nonexistent.invalid/",
  });
  assert.strictEqual(unresolvable.status, 422);
  assert.strictEqual(
    unresolvable.body.error.message,
    "Destination URL is not allowed",
  );
});

test("customHeaders reject bad names and values", async () => {
  const withHeaders = (customHeaders) =>
    create({ name: "x", url: URL_OK, customHeaders });
  for (const customHeaders of [
    { "Bad Name": "v" },
    { "Content-Length": "5" },
    { Host: "evil.example" },
    { "X-Ok": "line\r\nInjected: 1" },
    { "X-Ok": "a".repeat(1001) },
  ]) {
    const res = await withHeaders(customHeaders);
    assert.strictEqual(res.status, 422);
    assert.strictEqual(res.body.error.code, "VALIDATION_FAILED");
  }
});

test("SSRF re-check on patch only when url changes", async () => {
  const { body } = await create({ name: "p", url: URL_OK });
  const bad = await agent
    .patch(`/api/v1/destinations/${body.id}`)
    .send({ url: "http://10.0.0.5/" });
  assert.strictEqual(bad.status, 422);
  assert.strictEqual(bad.body.error.message, "Destination URL is not allowed");
  const good = await agent
    .patch(`/api/v1/destinations/${body.id}`)
    .send({ url: "http://93.184.216.34:8080/other" });
  assert.strictEqual(good.status, 200);
  assert.strictEqual(good.body.url, "http://93.184.216.34:8080/other");
});

test("filter is stored, cleared and validated", async () => {
  const filter = [
    { field: "method", op: "equals", value: "POST" },
    { field: "header.x-signature", op: "exists" },
  ];
  const created = await create({ name: "f", url: URL_OK, filter });
  assert.strictEqual(created.status, 201);
  assert.deepStrictEqual(created.body.filter, filter);
  const stored = await Destination.findOne({
    where: { publicId: created.body.id },
  });
  assert.deepStrictEqual(stored.filter, filter);
  const cleared = await agent
    .patch(`/api/v1/destinations/${created.body.id}`)
    .send({ filter: null });
  assert.strictEqual(cleared.status, 200);
  assert.strictEqual(cleared.body.filter, null);
  assert.strictEqual((await stored.reload()).filter, null);
  for (const badFilter of [
    [{ field: "method", op: "matches", value: "POST" }],
    [{ field: "path", op: "equals", value: "/" }],
    [{ field: "header.Authorization", op: "exists" }],
    [{ field: "method", op: "exists", value: "POST" }],
    [{ field: "method", op: "equals" }],
    Array.from({ length: 11 }, () => ({ field: "method", op: "exists" })),
  ]) {
    const res = await create({ name: "bad", url: URL_OK, filter: badFilter });
    assert.strictEqual(res.status, 422, JSON.stringify(badFilter));
    assert.strictEqual(res.body.error.code, "VALIDATION_FAILED");
  }
  await agent.delete(`/api/v1/destinations/${created.body.id}`);
});

test("quota counts non-deleted destinations per endpoint", async () => {
  assert.strictEqual(
    (await create({ name: "second", url: URL_OK })).status,
    201,
  );
  assert.strictEqual(
    (await create({ name: "third", url: URL_OK })).status,
    201,
  );
  const over = await create({ name: "fourth", url: URL_OK });
  assert.strictEqual(over.status, 422);
  assert.strictEqual(over.body.error.code, "QUOTA_EXCEEDED");
});

test("unverified user gets 403 on create", async () => {
  const unverified = await signUp("unverified-dest@example.com", {
    verify: false,
  });
  const blocked = await unverified
    .post("/api/v1/endpoints/ep_any/destinations")
    .send({ name: "x", url: URL_OK });
  assert.strictEqual(blocked.status, 403);
  assert.strictEqual(blocked.body.error.code, "EMAIL_NOT_VERIFIED");
});
