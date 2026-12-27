const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { app, sequelize, resetDatabase, signUp } = require("./helpers");
const { startReceiver } = require("./receiver");
const { Endpoint, Event } = require("../models");
const { listen } = require("../scripts/listen");

let agent;
let token;
let endpoint;
let server;
let api;
let receiver;

before(async () => {
  await resetDatabase();
  agent = await signUp("listen@example.com");
  ({ token } = (await agent.post("/api/v1/tokens").send({ name: "cli" })).body);
  server = http.createServer(app.callback());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  api = `http://127.0.0.1:${server.address().port}`;
  receiver = await startReceiver();
});
beforeEach(async () => {
  receiver.requests.length = 0;
  endpoint = (await agent.post("/api/v1/endpoints").send({ name: "cli" })).body;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await receiver.close();
  await sequelize.close();
});

const capture = (path, options) =>
  fetch(`${api}/h/${endpoint.slug}${path}`, { method: "POST", ...options });

const until = async (check) => {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out");
};

const start = async (options = {}) => {
  const controller = new AbortController();
  const lines = [];
  const done = listen({
    api,
    token,
    endpointId: endpoint.id,
    target: `${receiver.url}/local?k=1`,
    signal: controller.signal,
    intervalMs: 50,
    log: (line) => lines.push(line),
    ...options,
  }).catch((err) => err);
  const stop = () => {
    controller.abort();
    return done;
  };
  await until(() => lines.some((line) => line.startsWith("Waiting")));
  return { lines, stop };
};

test("later events arrive in order and intact, earlier ones do not", async () => {
  await capture("/before", { body: "old" });
  const { stop } = await start();
  const bytes = Buffer.from([0, 255, 10, 13, 128]);
  await capture("/one?x=1&y=a%20b", {
    method: "PUT",
    body: bytes,
    headers: {
      "x-custom": "yes",
      authorization: "Bearer sender",
      cookie: "a=b",
    },
  });
  await capture("/two", { body: "2" });
  await capture("/", { body: "3" });
  await until(() => receiver.requests.length === 3);
  await stop();

  const [first] = receiver.requests;
  assert.deepStrictEqual(
    receiver.requests.map(({ method, url }) => `${method} ${url}`),
    [
      "PUT /local/one?k=1&x=1&y=a%20b",
      "POST /local/two?k=1",
      "POST /local?k=1",
    ],
  );
  assert.ok(first.body.equals(bytes));
  assert.strictEqual(first.headers["x-custom"], "yes");
  assert.match(first.headers["x-relay-event-id"], /^evt_/);
  assert.strictEqual(first.headers.authorization, undefined);
  assert.strictEqual(first.headers.cookie, undefined);
});

test("a path that climbs above the local URL is not sent", async () => {
  const { lines, stop } = await start();
  const captureRaw = (path) =>
    new Promise((resolve, reject) =>
      http
        .request(`${api}/`, { method: "POST", path }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        })
        .on("error", reject)
        .end(),
    );
  for (const path of ["/../admin", "/%2e%2e/admin/%zz"])
    assert.strictEqual(await captureRaw(`/h/${endpoint.slug}/x${path}`), 200);
  await capture("/fine");
  await until(() => lines.length === 4);
  await stop();
  assert.deepStrictEqual(
    receiver.requests.map(({ url }) => url),
    ["/local/fine?k=1"],
  );
  assert.strictEqual(lines.filter((l) => l.includes("not sent")).length, 2);
});

test("a local server that is down is reported and the next event is still tried", async () => {
  const { lines, stop } = await start({ target: "http://127.0.0.1:1/x" });
  await capture("/a", { body: "a" });
  await capture("/b", { body: "b" });
  await until(() => lines.length === 3);
  await stop();
  assert.match(lines[1], /^POST \/a -> .*ECONNREFUSED/);
  assert.match(lines[2], /^POST \/b -> .*ECONNREFUSED/);
});

test("a wrong token or endpoint stops with a message that hides the token", async () => {
  const options = { api, target: receiver.url, log: () => {} };
  await assert.rejects(
    listen({ ...options, token: "rly_wrong-value", endpointId: endpoint.id }),
    { message: "The API token is not valid" },
  );
  await assert.rejects(listen({ ...options, token, endpointId: "ep_none" }), {
    message: "Endpoint not found",
  });
});

test("control characters never reach the terminal, and a late event is not missed", async () => {
  await capture("/newest", { body: "x" });
  const { lines, stop } = await start();
  const row = await Endpoint.findOne({ where: { slug: endpoint.slug } });
  await Event.create({
    endpointId: row.id,
    method: "POST",
    path: "/\u001b[31mred",
    headers: {},
    bodySize: 0,
    sourceIp: Buffer.from([127, 0, 0, 1]),
    receivedAt: new Date(Date.now() - 3000),
  });
  await until(() => lines.length === 2);
  await stop();
  assert.match(lines[1], /^POST \/\?\[31mred -> /);
  assert.ok(!lines.join("").includes("\u001b"));
});
