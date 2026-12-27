const { test } = require("node:test");
const assert = require("node:assert");
const { matchesFilter } = require("../utils/filter");
const event = {
  method: "POST",
  headers: { "X-Signature": "abc" },
  bodyJson: {
    data: { object: { type: "payment" } },
    items: [{ id: 42 }],
    count: 5,
    empty: null,
  },
};
const one = (field, op, value, e = event) =>
  matchesFilter([{ field, op, value }], e);
test("filter matching", () => {
  assert.ok(matchesFilter(null, event));
  assert.ok(matchesFilter([], event));
  const all = [{ field: "method", op: "equals", value: "POST" }];
  all.push({ field: "body.items.0.id", op: "equals", value: "42" });
  assert.ok(matchesFilter(all, event));
  all.push({ field: "method", op: "equals", value: "GET" });
  assert.ok(!matchesFilter(all, event));
  for (const [field, value] of [
    ["method", "POST"],
    ["header.x-signature", "abc"],
    ["body.data.object.type", "payment"],
    ["body.items.0.id", 42],
    ["body.items.0.id", "42"],
    ["body.count", "5"],
  ]) {
    assert.ok(one(field, "equals", value), field);
    assert.ok(one(field, "not_equals", "other"), field);
    assert.ok(!one(field, "not_equals", value), field);
    assert.ok(one(field, "exists"), field);
  }
  assert.ok(!one("body.data.object.type", "equals", "charge"));
  assert.ok(!one("body.data", "equals", "x"));
  assert.ok(!one("body.empty", "equals", "null"));
  assert.ok(!one("body.missing", "equals", "x"));
  assert.ok(one("body.missing", "not_equals", "x"));
  assert.ok(!one("body.missing.x", "exists"));
  const noBody = { method: "GET", headers: {}, bodyJson: null };
  assert.ok(!one("body.x", "exists", undefined, noBody));
  assert.ok(!one("body.x", "equals", "x", noBody));
  assert.ok(one("body.x", "not_equals", "x", noBody));
  for (const [field, bodyJson] of [
    ["body.__proto__.x", event.bodyJson],
    ["body.constructor", event.bodyJson],
    ["body.length", "text"],
  ]) {
    const e = { method: "POST", headers: {}, bodyJson };
    assert.ok(!one(field, "exists", undefined, e), field);
    assert.ok(!one(field, "equals", "text", e), field);
  }
});
