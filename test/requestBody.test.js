const { test, after } = require("node:test");
const assert = require("node:assert");
const zlib = require("node:zlib");
const { app, request, sequelize } = require("./helpers");

const postGzip = (body) =>
  request(app.callback())
    .post("/api/v1/auth/login")
    .set("Content-Type", "application/json")
    .set("Content-Encoding", "gzip")
    .serialize((data) => data)
    .send(body);

test("a broken gzip body is 422", async () => {
  const full = zlib.gzipSync(
    JSON.stringify({ email: "a@example.com", password: "x" }),
  );
  for (const body of [Buffer.from("not gzip"), full.subarray(0, 15)]) {
    const res = await postGzip(body);
    assert.strictEqual(res.status, 422);
    assert.strictEqual(res.body.error.code, "VALIDATION_FAILED");
  }
});

after(() => sequelize.close());
