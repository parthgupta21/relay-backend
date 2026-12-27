const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { PASSWORD, sequelize, resetDatabase, signUp } = require("./helpers");
const { User, Workspace, WorkspaceMember } = require("../models");

const API = "/api/v1";

let owner;
let shared;

const idOf = async (agent) =>
  (await agent.get(`${API}/auth/me`)).body.workspace.id;

const join = async (email) => {
  const agent = await signUp(email);
  const user = await User.findOne({ where: { email } });
  const { id } = await Workspace.findOne({ where: { publicId: shared } });
  await WorkspaceMember.create({ workspaceId: id, userId: user.id });
  return { agent, own: await idOf(agent), user, workspaceId: id };
};

const switchTo = (agent, workspaceId) =>
  agent.post(`${API}/auth/switch-workspace`).send({ workspaceId });

before(async () => {
  await resetDatabase();
  owner = await signUp("team-owner@example.com");
  shared = await idOf(owner);
  await owner.post(`${API}/endpoints`).send({ name: "shared" });
});
after(() => sequelize.close());

test("a member sees both workspaces, switches and works in the shared one", async () => {
  const { agent, own } = await join("member-1@example.com");
  const list = await agent.get(`${API}/auth/workspaces`);
  assert.deepStrictEqual(list.body.items, [
    {
      id: own,
      role: "owner",
      ownerEmail: "member-1@example.com",
      active: true,
    },
    {
      id: shared,
      role: "member",
      ownerEmail: "team-owner@example.com",
      active: false,
    },
  ]);
  assert.deepStrictEqual((await agent.get(`${API}/endpoints`)).body, []);

  const switched = await switchTo(agent, shared);
  assert.strictEqual(switched.status, 200);
  assert.strictEqual(switched.body.workspace.role, "member");
  assert.deepStrictEqual(
    (await agent.get(`${API}/auth/me`)).body,
    switched.body,
  );
  assert.deepStrictEqual(
    (await agent.get(`${API}/endpoints`)).body.map(({ name }) => name),
    ["shared"],
  );
  const created = await agent.post(`${API}/endpoints`).send({ name: "by b" });
  assert.strictEqual(created.status, 201);
  assert.strictEqual((await owner.get(`${API}/endpoints`)).body.length, 2);

  assert.strictEqual((await switchTo(agent, own)).body.workspace.role, "owner");
  assert.deepStrictEqual((await agent.get(`${API}/endpoints`)).body, []);
});

test("a member cannot touch the API tokens of the shared workspace", async () => {
  const issued = (await owner.post(`${API}/tokens`).send({ name: "ci" })).body;
  const { agent, own } = await join("member-2@example.com");
  await switchTo(agent, shared);
  for (const res of [
    await agent.get(`${API}/tokens`),
    await agent.post(`${API}/tokens`).send({ name: "mine" }),
    await agent.delete(`${API}/tokens/${issued.id}`),
  ])
    assert.strictEqual(res.status, 403);
  assert.strictEqual((await owner.get(`${API}/tokens`)).body.length, 1);
  await switchTo(agent, own);
  assert.strictEqual((await agent.get(`${API}/tokens`)).status, 200);
});

test("deleting an account from a shared workspace deletes only the member's own", async () => {
  const { agent, own, user, workspaceId } = await join("member-3@example.com");
  await switchTo(agent, shared);
  const res = await agent
    .post(`${API}/account/delete`)
    .send({ password: PASSWORD });
  assert.strictEqual(res.status, 204);
  const status = async (publicId) =>
    (await Workspace.findOne({ where: { publicId } })).status;
  assert.strictEqual(await status(own), "deleted");
  assert.strictEqual(await status(shared), "active");
  assert.strictEqual((await owner.get(`${API}/endpoints`)).status, 200);
  assert.strictEqual(
    await WorkspaceMember.count({ where: { workspaceId, userId: user.id } }),
    0,
  );
});

test("a removed member is back in their own workspace on the next request", async () => {
  const { agent, own, user, workspaceId } = await join("member-4@example.com");
  await switchTo(agent, shared);
  const [endpoint] = (await agent.get(`${API}/endpoints`)).body;
  await WorkspaceMember.destroy({ where: { workspaceId, userId: user.id } });
  assert.strictEqual(await idOf(agent), own);
  assert.strictEqual(
    (await agent.get(`${API}/endpoints/${endpoint.id}`)).status,
    404,
  );
  assert.strictEqual((await switchTo(agent, shared)).status, 404);
});

test("a stranger cannot switch to a workspace, real or made up", async () => {
  const stranger = await signUp("stranger@example.com");
  const own = await idOf(stranger);
  const real = await switchTo(stranger, shared);
  const fake = await switchTo(stranger, "ws_00000000000000000000000000");
  assert.strictEqual(real.status, 404);
  assert.strictEqual(fake.status, 404);
  assert.strictEqual(real.body.error.message, fake.body.error.message);
  assert.strictEqual(await idOf(stranger), own);
});

test("a member of a suspended or deleted workspace falls back to their own", async () => {
  const { agent, own, workspaceId } = await join("member-5@example.com");
  const setStatus = (status, where) => Workspace.update({ status }, { where });
  await switchTo(agent, shared);
  await setStatus("suspended", { id: workspaceId });
  assert.strictEqual(await idOf(agent), own);
  assert.strictEqual((await switchTo(agent, shared)).status, 404);
  await setStatus("active", { id: workspaceId });
  assert.strictEqual(await idOf(agent), shared);

  await setStatus("suspended", { publicId: own });
  assert.strictEqual((await switchTo(agent, own)).status, 404);
  assert.strictEqual(await idOf(agent), shared);
  await setStatus("active", { publicId: own });

  await owner.post(`${API}/account/delete`).send({ password: PASSWORD });
  assert.strictEqual(await idOf(agent), own);
  const list = await agent.get(`${API}/auth/workspaces`);
  assert.strictEqual(list.body.items.length, 1);
});
