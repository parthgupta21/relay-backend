const { test, before, after } = require("node:test");
const assert = require("node:assert");
const {
  app,
  request,
  sequelize,
  resetDatabase,
  signUp,
  waitForEmail,
  tokenFrom,
} = require("./helpers");
const {
  AuditLog,
  User,
  Workspace,
  WorkspaceInvite,
  WorkspaceMember,
} = require("../models");
const { purgeExpired } = require("../services/retention");

const API = "/api/v1";
const SUBJECT = "You are invited";

let owner;
let shared;

const idOf = async (agent) =>
  (await agent.get(`${API}/auth/me`)).body.workspace.id;
const invite = (agent, email) =>
  agent.post(`${API}/members/invites`).send({ email });
const accept = (agent, token) =>
  agent.post(`${API}/members/accept`).send({ token });
const invited = async (agent, email) => {
  const res = await invite(agent, email);
  assert.strictEqual(res.status, 201);
  return { ...res.body, token: tokenFrom(await waitForEmail(email, SUBJECT)) };
};
const newMember = async (email) => {
  const agent = await signUp(email);
  const { token } = await invited(owner, email);
  assert.strictEqual((await accept(agent, token)).status, 200);
  const { publicId } = await User.findOne({ where: { email } });
  return { agent, id: publicId };
};

before(async () => {
  await resetDatabase();
  owner = await signUp("invite-owner@example.com");
  shared = await idOf(owner);
  await owner.post(`${API}/endpoints`).send({ name: "shared" });
});
after(() => sequelize.close());

test("an invited user accepts once and works in the shared workspace", async () => {
  const guest = await signUp("guest@example.com");
  const res = await invite(owner, " Guest@Example.com ");
  assert.strictEqual(res.status, 201);
  assert.deepStrictEqual(Object.keys(res.body), ["id", "email", "expiresAt"]);
  const token = tokenFrom(await waitForEmail("guest@example.com", SUBJECT));

  const accepted = await accept(guest, token);
  assert.strictEqual(accepted.status, 200);
  assert.strictEqual(accepted.body.workspace.id, shared);
  assert.strictEqual(accepted.body.workspace.role, "member");
  assert.strictEqual((await guest.get(`${API}/endpoints`)).body.length, 1);
  assert.strictEqual((await accept(guest, token)).status, 422);

  const seen = (await owner.get(`${API}/members`)).body;
  assert.strictEqual(seen.owner.email, "invite-owner@example.com");
  assert.deepStrictEqual(
    seen.members.map(({ email }) => email),
    ["guest@example.com"],
  );
  assert.deepStrictEqual(seen.invites, []);
  for (const email of ["guest@example.com", "invite-owner@example.com"])
    assert.strictEqual((await invite(owner, email)).status, 409);
});

test("a wrong account, expired, revoked, replaced or made-up token all fail alike", async () => {
  const email = "target@example.com";
  const target = await signUp(email);
  const thief = await signUp("thief@example.com");
  const answers = [];
  const refuse = async (agent, token) => {
    const res = await accept(agent, token);
    answers.push(`${res.status} ${res.body.error.message}`);
  };

  const first = await invited(owner, email);
  await refuse(thief, first.token);
  const second = await invited(owner, email);
  await refuse(target, first.token);
  await WorkspaceInvite.update(
    { expiresAt: new Date(Date.now() - 1000) },
    { where: { publicId: second.id } },
  );
  await refuse(target, second.token);
  assert.deepStrictEqual((await owner.get(`${API}/members`)).body.invites, []);
  const third = await invited(owner, email);
  assert.strictEqual(
    (await owner.delete(`${API}/members/invites/${third.id}`)).status,
    204,
  );
  await refuse(target, third.token);
  await refuse(target, "made-up");

  assert.strictEqual(answers.length, 5);
  assert.strictEqual(new Set(answers).size, 1, answers.join("\n"));
  const { id } = await User.findOne({ where: { email } });
  assert.strictEqual(await WorkspaceMember.count({ where: { userId: id } }), 0);
});

test("a member cannot manage people, and an API token cannot reach members", async () => {
  const { agent } = await newMember("plain-member@example.com");
  const { agent: other, id: otherId } = await newMember("other@example.com");
  const open = await invited(owner, "open@example.com");
  for (const res of [
    await invite(agent, "friend@example.com"),
    await agent.delete(`${API}/members/invites/${open.id}`),
    await agent.delete(`${API}/members/${otherId}`),
  ])
    assert.strictEqual(res.status, 403);
  const seen = (await agent.get(`${API}/members`)).body;
  assert.deepStrictEqual(seen.invites, []);
  assert.ok(seen.members.length >= 2);
  assert.strictEqual(await idOf(other), shared);

  const { token } = (await owner.post(`${API}/tokens`).send({ name: "ci" }))
    .body;
  const bearer = (req) => req.set("Authorization", `Bearer ${token}`);
  const http = () => request(app.callback());
  for (const req of [
    http().get(`${API}/members`),
    http().post(`${API}/members/invites`).send({ email: "x@example.com" }),
    http().post(`${API}/members/accept`).send({ token: "x" }),
    http().post(`${API}/members/leave`),
    http().delete(`${API}/members/${otherId}`),
  ])
    assert.strictEqual((await bearer(req)).status, 401);
});

test("another owner cannot see or remove this workspace's people", async () => {
  const { agent, id } = await newMember("kept@example.com");
  const open = await invited(owner, "kept-open@example.com");
  const stranger = await signUp("other-owner@example.com");
  assert.strictEqual(
    (await stranger.delete(`${API}/members/${id}`)).status,
    404,
  );
  assert.strictEqual(
    (await stranger.delete(`${API}/members/invites/${open.id}`)).status,
    404,
  );
  assert.deepStrictEqual(
    (await stranger.get(`${API}/members`)).body.members,
    [],
  );
  assert.strictEqual(await idOf(agent), shared);
});

test("removing and leaving take effect at once, and the owner cannot leave", async () => {
  const removed = await newMember("removed@example.com");
  assert.strictEqual(
    (await owner.delete(`${API}/members/${removed.id}`)).status,
    204,
  );
  assert.notStrictEqual(await idOf(removed.agent), shared);
  assert.strictEqual(
    (await owner.delete(`${API}/members/${removed.id}`)).status,
    404,
  );

  const leaver = await newMember("leaver@example.com");
  assert.strictEqual(
    (await leaver.agent.post(`${API}/members/leave`)).status,
    204,
  );
  assert.notStrictEqual(await idOf(leaver.agent), shared);
  for (const agent of [leaver.agent, owner])
    assert.strictEqual((await agent.post(`${API}/members/leave`)).status, 422);
});

test("ten parallel invites for the last place create exactly one", async () => {
  const boss = await signUp("full@example.com");
  for (let i = 0; i < 9; i++)
    assert.strictEqual(
      (await invite(boss, `seat-${i}@example.com`)).status,
      201,
    );
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) => invite(boss, `last-${i}@example.com`)),
  );
  const statuses = results.map(({ status }) => status).sort();
  assert.deepStrictEqual(statuses, [201, ...Array(9).fill(422)]);
  assert.strictEqual((await invite(boss, "seat-0@example.com")).status, 201);
  const { id } = await Workspace.findOne({
    where: { publicId: await idOf(boss) },
  });
  assert.strictEqual(
    await WorkspaceInvite.count({ where: { workspaceId: id } }),
    10,
  );
});

test("tokens stay out of answers and the audit log, and expired invites are purged", async () => {
  const { id, token, ...rest } = await invited(owner, "audit@example.com");
  assert.ok(!JSON.stringify(rest).includes(token));
  const rows = await AuditLog.findAll({ where: { action: "member.invited" } });
  assert.ok(rows.some((row) => row.meta.inviteId === id));
  assert.ok(!JSON.stringify(rows).includes(token));
  assert.ok(!JSON.stringify(rows).includes("audit@example.com"));
  const stored = await WorkspaceInvite.findOne({ where: { publicId: id } });
  assert.ok(!stored.tokenHash.equals(Buffer.from(token)));

  await stored.update({ expiresAt: new Date(Date.now() - 1000) });
  await purgeExpired();
  assert.strictEqual(
    await WorkspaceInvite.count({ where: { publicId: id } }),
    0,
  );
});
