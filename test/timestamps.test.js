const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { sequelize, resetDatabase, signUp } = require("./helpers");

let agent;

before(async () => {
  await resetDatabase();
  agent = await signUp("timestamps@example.com");
});
after(() => sequelize.close());

test("creation times keep their milliseconds in create and list answers", async () => {
  for (let round = 0; round < 2; round++) {
    const endpoint = (
      await agent.post("/api/v1/endpoints").send({ name: `e${round}` })
    ).body;
    const endpoints = (await agent.get("/api/v1/endpoints")).body;
    assert.strictEqual(
      endpoint.createdAt,
      endpoints.find((item) => item.id === endpoint.id).createdAt,
    );

    const destination = (
      await agent
        .post(`/api/v1/endpoints/${endpoint.id}/destinations`)
        .send({ name: `d${round}`, url: "http://93.184.216.34/hook" })
    ).body;
    const destinations = (
      await agent.get(`/api/v1/endpoints/${endpoint.id}/destinations`)
    ).body;
    assert.strictEqual(
      destination.createdAt,
      destinations.find((item) => item.id === destination.id).createdAt,
    );

    const token = (
      await agent.post("/api/v1/tokens").send({ name: `t${round}` })
    ).body;
    const tokens = (await agent.get("/api/v1/tokens")).body;
    assert.strictEqual(
      token.createdAt,
      tokens.find((item) => item.id === token.id).createdAt,
    );
  }
});
