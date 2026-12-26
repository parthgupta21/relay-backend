const { test, before, after } = require("node:test");
const assert = require("node:assert");
const http = require("http");
const IORedis = require("ioredis");
const { Worker } = require("bullmq");
const { io: connect } = require("socket.io-client");
const {
  app,
  request,
  sequelize,
  resetDatabase,
  signUp,
  newAgent,
  waitForEmail,
  tokenFrom,
  PASSWORD,
} = require("./helpers");
const { startReceiver } = require("./receiver");
const { Session, User, Workspace } = require("../models");
const { attach } = require("../services/realtime");
const { processJob } = require("../services/delivery");
const queue = require("../services/queue");

let server;
let realtime;
let receiver;
let worker;
let workerConnection;
let agent;
let endpoint;
let socket;
let otherSocket;

const cookieHeader = (user) => ({
  Cookie: user.jar
    .getCookie("relay_sid", {
      domain: "127.0.0.1",
      path: "/",
      secure: false,
      script: false,
    })
    .toValueString(),
});

const openSocket = (user) =>
  connect(`http://127.0.0.1:${server.address().port}`, {
    extraHeaders: cookieHeader(user),
  });

const openConnected = async (t, user) => {
  const client = openSocket(user);
  t.after(() => client.close());
  await nextMessage(client, "connect");
  return client;
};

const nextMessage = (target, type) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${type}`)), 5000);
    target.once(type, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
  });

const ingest = () =>
  request(app.callback()).post(`/h/${endpoint.slug}`).send({ hello: "world" });

before(async () => {
  await resetDatabase();
  server = http.createServer(app.callback());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  realtime = attach(server);
  agent = await signUp("live@example.com");
  endpoint = (await agent.post("/api/v1/endpoints").send({ name: "live" }))
    .body;
  const other = await signUp("other@example.com");
  socket = openSocket(agent);
  otherSocket = openSocket(other);
  await Promise.all([
    nextMessage(socket, "connect"),
    nextMessage(otherSocket, "connect"),
  ]);
  receiver = await startReceiver();
  workerConnection = new IORedis(process.env.REDIS_URL, {
    maxRetriesPerRequest: null,
  });
  worker = new Worker(queue.QUEUE_NAME, processJob, {
    connection: workerConnection,
  });
  await worker.waitUntilReady();
});

after(async () => {
  socket.close();
  otherSocket.close();
  await realtime.close();
  await worker.close();
  workerConnection.disconnect();
  await receiver.close();
  await sequelize.close();
});

test("a socket without a session cookie is rejected", async () => {
  const anonymous = connect(`http://127.0.0.1:${server.address().port}`);
  const err = await nextMessage(anonymous, "connect_error");
  anonymous.close();
  assert.strictEqual(err.message, "UNAUTHENTICATED");
});

test("a socket from a foreign origin is rejected", async () => {
  const foreign = connect(`http://127.0.0.1:${server.address().port}`, {
    extraHeaders: { ...cookieHeader(agent), Origin: "http://evil.example" },
    reconnection: false,
  });
  const err = await nextMessage(foreign, "connect_error");
  foreign.close();
  assert.notStrictEqual(err.message, "UNAUTHENTICATED");
});

test("event.created reaches only the owning workspace, with public ids", async () => {
  const leaked = [];
  otherSocket.on("event.created", (message) => leaked.push(message));
  const received = nextMessage(socket, "event.created");

  const res = await ingest();

  assert.deepStrictEqual(await received, {
    endpointId: endpoint.id,
    eventId: res.body.id,
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepStrictEqual(leaked, []);
});

test("logout closes only that session's socket", async (t) => {
  const email = "logout-socket@example.com";
  const first = await signUp(email);
  const second = newAgent();
  await second.post("/api/v1/auth/login").send({ email, password: PASSWORD });
  const firstSocket = await openConnected(t, first);
  const secondSocket = await openConnected(t, second);

  const closed = nextMessage(firstSocket, "disconnect");
  assert.strictEqual((await first.post("/api/v1/auth/logout")).status, 204);
  await closed;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.strictEqual(secondSocket.connected, true);
});

test("password reset closes every socket of the user", async (t) => {
  const email = "reset-socket@example.com";
  const first = await signUp(email);
  const second = newAgent();
  await second.post("/api/v1/auth/login").send({ email, password: PASSWORD });
  const firstSocket = await openConnected(t, first);
  const secondSocket = await openConnected(t, second);

  await newAgent().post("/api/v1/auth/forgot-password").send({ email });
  const text = await waitForEmail(email, "Reset");
  const closed = [
    nextMessage(firstSocket, "disconnect"),
    nextMessage(secondSocket, "disconnect"),
  ];
  const reset = await newAgent()
    .post("/api/v1/auth/reset-password")
    .send({ token: tokenFrom(text), password: "a-new-password-1" });
  assert.strictEqual(reset.status, 204);
  await Promise.all(closed);
});

test("suspending a workspace closes its sockets and no others", async (t) => {
  const operatorEmail = "socket-operator@example.com";
  const operator = await signUp(operatorEmail);
  await User.update({ isOperator: true }, { where: { email: operatorEmail } });
  const tenantEmail = "suspended-socket@example.com";
  const tenant = await signUp(tenantEmail);
  const outsider = await signUp("active-socket@example.com");
  const tenantSocket = await openConnected(t, tenant);
  const outsiderSocket = await openConnected(t, outsider);

  const workspace = await Workspace.findOne({
    include: [{ association: "owner", where: { email: tenantEmail } }],
  });
  const closed = nextMessage(tenantSocket, "disconnect");
  const res = await operator
    .patch(`/api/v1/admin/workspaces/${workspace.publicId}`)
    .send({ status: "suspended" });
  assert.strictEqual(res.status, 200);
  await closed;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.strictEqual(outsiderSocket.connected, true);
});

test("an expired session closes its socket", async (t) => {
  const email = "expired-socket@example.com";
  const agent = await signUp(email);
  const user = await User.findOne({ where: { email } });
  await Session.update(
    { expiresAt: new Date(Date.now() + 700) },
    { where: { userId: user.id } },
  );
  const socket = openSocket(agent);
  t.after(() => socket.close());
  const closed = nextMessage(socket, "disconnect");
  await nextMessage(socket, "connect");
  await closed;
});

test(
  "delivery.updated reports in_flight then succeeded",
  { timeout: 10000 },
  async () => {
    await agent
      .post(`/api/v1/endpoints/${endpoint.id}/destinations`)
      .send({ name: "ok", url: `${receiver.url}/ok` });
    const statuses = [];
    const succeeded = new Promise((resolve) =>
      socket.on("delivery.updated", (message) => {
        statuses.push(message.status);
        if (message.status === "succeeded") resolve(message);
      }),
    );

    const res = await ingest();

    const message = await succeeded;
    assert.deepStrictEqual(statuses, ["in_flight", "succeeded"]);
    assert.strictEqual(message.eventId, res.body.id);
    assert.match(message.deliveryId, /^dlv_/);
  },
);
