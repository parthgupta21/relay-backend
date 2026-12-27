const { test } = require("node:test");
const assert = require("node:assert");
const {
  placeholders,
  isKnown,
  render,
  TemplateTooLargeError,
} = require("../utils/template");
const event = {
  method: "POST",
  path: "/orders",
  queryString: "x=1",
  publicId: "evt_1",
  receivedAt: new Date("2026-01-01T00:00:00.000Z"),
  headers: { "X-Signature": "abc" },
  bodyJson: {
    a: 1,
    b: true,
    obj: { x: "$&" },
    list: [1, 2],
    nil: null,
    tpl: "{{method}}",
  },
};
test("placeholders and isKnown", () => {
  assert.deepStrictEqual(placeholders(["{{method}}"]), ["method"]);
  assert.deepStrictEqual(
    placeholders({ "{{k}}": ["{{ body.a }}", "{{ header.X-Signature }}"] }),
    ["body.a", "header.X-Signature"],
  );
  for (const n of "method path query event.id event.receivedAt body body.a.b header.X-Signature".split(
    " ",
  ))
    assert.ok(isKnown(n), n);
  for (const n of ["env.SECRET", "body.", "body.a b", "header."])
    assert.ok(!isKnown(n), n);
});
test("render keeps types, fills text and never expands data", () => {
  for (const [value, expected] of [
    ["{{ body.a }}", 1],
    ["{{body.b}}", true],
    ["{{body.obj}}", { x: "$&" }],
    ["{{body.list}}", [1, 2]],
    ["{{body.nil}}", null],
    ["{{body.none}}", null],
    ["x{{body.none}}{{body.a}}{{body.obj}}", 'x1{"x":"$&"}'],
    ["{{body.list}}-{{body.none}}", "[1,2]-"],
    ["{{body.tpl}}", "{{method}}"],
    ["x {{body.tpl}}", "x {{method}}"],
    ["{{method}}", "POST"],
    ["{{path}}", "/orders"],
    ["{{event.id}}", "evt_1"],
    ["{{event.receivedAt}}", "2026-01-01T00:00:00.000Z"],
    ["{{header.x-signature}}", "abc"],
    ["{{query}}", "x=1"],
    ["{{body}}", event.bodyJson],
    ["{{body.__proto__.x}}", null],
    ["{{body.constructor}}", null],
  ])
    assert.deepStrictEqual(render(value, event), expected);
  assert.strictEqual(render({ "{{k}}": "x" }, event)["{{k}}"], "x");
  assert.deepStrictEqual(render(["{{body.a}}"], event), [1]);
  const proto = render(JSON.parse('{"__proto__":{"polluted":true}}'), event);
  assert.ok(Object.hasOwn(proto, "__proto__"));
  assert.strictEqual({}.polluted, undefined);
});
test("a filled body over 1 MB is refused", () => {
  const bigEvent = {
    ...event,
    bodyJson: { value: "a".repeat(100000) },
  };
  assert.throws(
    () => render(Array(30).fill("{{body}}"), bigEvent),
    TemplateTooLargeError,
  );
  assert.doesNotThrow(() => render("{{body}}", bigEvent));
});
