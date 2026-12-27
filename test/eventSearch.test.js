const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { sequelize, resetDatabase, signUp } = require("./helpers");
const { Endpoint, Event } = require("../models");

const NEEDLES = {
  5: { path: "/needle-7" },
  10: { body: Buffer.from('{"order":"needle-7"}') },
  1200: { idempotencyKey: "needle-7" },
  2290: { method: "PUT", body: Buffer.from('{"order":"needle-7"}') },
};
const start = Date.parse("2026-01-01T00:00:00.000Z");

let agent;
let endpoint;

const createEndpoint = async (name, count, fields) => {
  const created = (await agent.post("/api/v1/endpoints").send({ name })).body;
  const { id } = await Endpoint.findOne({ where: { slug: created.slug } });
  await Event.bulkCreate(
    Array.from({ length: count }, (_, i) => ({
      endpointId: id,
      method: "POST",
      path: "/x",
      headers: {},
      body: Buffer.from(JSON.stringify({ n: i })),
      bodySize: 10,
      sourceIp: Buffer.from([127, 0, 0, 1]),
      receivedAt: new Date(start + i * 1000),
      ...fields(i),
    })),
  );
  return created;
};

const get = (query, id = endpoint.id, as = agent) =>
  as.get(`/api/v1/endpoints/${id}/events`).query(query);

const walk = async (query, id) => {
  const items = [];
  let pages = 0;
  let cursor;
  do {
    const res = await get({ ...query, ...(cursor && { cursor }) }, id);
    assert.strictEqual(res.status, 200);
    items.push(...res.body.items);
    cursor = res.body.nextCursor;
    pages++;
  } while (cursor);
  return {
    pages,
    found: items.map((item) => (Date.parse(item.receivedAt) - start) / 1000),
  };
};

before(async () => {
  await resetDatabase();
  agent = await signUp("search@example.com");
  endpoint = await createEndpoint("search", 2300, (i) => NEEDLES[i]);
});
after(() => sequelize.close());

test("search walks the whole endpoint in bounded pages", async () => {
  const { pages, found } = await walk({ search: "needle-7" });
  assert.deepStrictEqual(found, [2290, 1200, 10, 5]);
  assert.strictEqual(pages, 3);
});

test("search keeps to limit, method and the workspace", async () => {
  const first = await get({ search: "needle-7", limit: 1 });
  assert.strictEqual(first.body.items.length, 1);
  const small = await walk({ search: "needle-7", limit: 1 });
  assert.deepStrictEqual(small.found, [2290, 1200, 10, 5]);
  const puts = await walk({ search: "needle-7", method: "put" });
  assert.deepStrictEqual(puts.found, [2290]);
  const other = await signUp("search-other@example.com");
  const stranger = await get({ search: "needle-7" }, endpoint.id, other);
  assert.strictEqual(stranger.status, 404);
});

test("search text is data, not SQL", async () => {
  for (const search of ["' OR 1=1 -- ", "%%", "needle_7", "\\' OR 1=1 #"]) {
    const { found } = await walk({ search });
    assert.deepStrictEqual(found, [], search);
  }
  for (const search of ["a", "a".repeat(201)])
    assert.strictEqual((await get({ search })).status, 422);
});

test("a page stops after 32 MB of bodies and the cursor goes on", async () => {
  const big = await createEndpoint("big", 5, () => ({
    path: "/needle-7",
    bodySize: 20 * 1024 * 1024,
  }));
  const first = await get({ search: "needle-7" }, big.id);
  assert.strictEqual(first.body.items.length, 1);
  const { pages, found } = await walk({ search: "needle-7" }, big.id);
  assert.deepStrictEqual(found, [4, 3, 2, 1, 0]);
  assert.strictEqual(pages, 5);
});
