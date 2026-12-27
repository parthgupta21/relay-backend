const { test } = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const { isSigned } = require("../utils/webhookSignature");

const secret = "whsec_unit_test_secret";
const other = "whsec_other_test_secret";
const raw = Buffer.from('{"event":"paid"}');
const changed = Buffer.from('{"event":"refunded"}');
const now = () => Math.floor(Date.now() / 1000);
const mac = (body, key) =>
  crypto.createHmac("sha256", key).update(body).digest();
const hex = (body, key) => mac(body, key).toString("hex");
const b64 = (body, key) => mac(body, key).toString("base64");
const flip = (encoding) => (value) =>
  encoding === "hex"
    ? value.slice(0, -1) + (parseInt(value.at(-1), 16) ^ 1).toString(16)
    : value.slice(0, -3) + (value.at(-3) === "A" ? "B" : "A") + value.slice(-2);

const cases = [
  {
    name: "stripe",
    verification: { type: "stripe" },
    header: "stripe-signature",
    encoding: "hex",
    make(body, key, time = now(), edit = (d) => d) {
      const data = Buffer.concat([Buffer.from(`${time}.`), body]);
      return `t=${time},v1=${edit(hex(data, key))}`;
    },
  },
  {
    name: "github",
    verification: { type: "github" },
    header: "x-hub-signature-256",
    encoding: "hex",
    make(body, key, _, edit = (d) => d) {
      return `sha256=${edit(hex(body, key))}`;
    },
  },
  {
    name: "shopify",
    verification: { type: "shopify" },
    header: "x-shopify-hmac-sha256",
    encoding: "base64",
    make(body, key, _, edit = (d) => d) {
      return edit(b64(body, key));
    },
  },
  {
    name: "razorpay",
    verification: { type: "razorpay" },
    header: "x-razorpay-signature",
    encoding: "hex",
    make(body, key, _, edit = (d) => d) {
      return edit(hex(body, key));
    },
  },
  {
    name: "hmac hex",
    verification: {
      type: "hmac",
      header: "x-my-sig",
      encoding: "hex",
      prefix: "v1=",
    },
    header: "x-my-sig",
    encoding: "hex",
    make(body, key, _, edit = (d) => d) {
      return `v1=${edit(hex(body, key))}`;
    },
  },
  {
    name: "hmac base64",
    verification: {
      type: "hmac",
      header: "x-my-sig",
      encoding: "base64",
      prefix: "v1=",
    },
    header: "x-my-sig",
    encoding: "base64",
    make(body, key, _, edit = (d) => d) {
      return `v1=${edit(b64(body, key))}`;
    },
  },
];

for (const c of cases) {
  test(`${c.name} accepts valid and rejects invalid signatures`, () => {
    const valid = c.make(raw, secret);
    const check = (value, body = raw) =>
      isSigned(c.verification, secret, { [c.header]: value }, body);
    assert.strictEqual(check(valid), true);
    assert.strictEqual(check(c.make(changed, secret)), false);
    assert.strictEqual(check(c.make(raw, other)), false);
    assert.strictEqual(isSigned(c.verification, secret, {}, raw), false);
    assert.strictEqual(check(""), false);
    assert.strictEqual(check([valid]), false);
    assert.strictEqual(
      check(c.make(raw, secret, now(), (d) => d.slice(0, -1))),
      false,
    );
    assert.strictEqual(
      check(c.make(raw, secret, now(), flip(c.encoding))),
      false,
    );
  });
}

test("stripe accepts a matching second v1 and checks timestamp freshness", () => {
  const time = now();
  const sign = (t, body = raw) =>
    hex(Buffer.concat([Buffer.from(`${t}.`), body]), secret);
  const wrong = flip("hex")(sign(time));
  const header = `t=${time},v1=${wrong},v1=${sign(time)},v0=${wrong}`;
  const check = (value) =>
    isSigned({ type: "stripe" }, secret, { "stripe-signature": value }, raw);
  assert.strictEqual(check(header), true);
  assert.strictEqual(check(`t=${time - 301},v1=${sign(time - 301)}`), false);
  assert.strictEqual(check(`t=${time + 301},v1=${sign(time + 301)}`), false);
  assert.strictEqual(check(`t=not-a-number,v1=${sign("not-a-number")}`), false);
  assert.strictEqual(check(`t=${time},v0=${sign(time)}`), false);
});

test("github requires the sha256= prefix", () => {
  assert.strictEqual(
    isSigned(
      { type: "github" },
      secret,
      { "x-hub-signature-256": hex(raw, secret) },
      raw,
    ),
    false,
  );
});
