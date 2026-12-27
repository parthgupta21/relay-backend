const { resolveField } = require("./filter");
const PLACEHOLDER = /\{\{\s*([^{}]+?)\s*\}\}/g;
const PLAIN = /^(method|path|query|event\.id|event\.receivedAt|body)$/;
const BODY = /^body(\.[^.\s]{1,100}){1,10}$/;
const HEADER = /^header\.[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/;
const MAX_FILLED = 1024 * 1024;
class TemplateTooLargeError extends Error {
  constructor() {
    super("The transformed body is larger than 1 MB");
  }
}
const placeholders = (template) => {
  if (typeof template === "string")
    return [...template.matchAll(PLACEHOLDER)].map((match) => match[1]);
  if (!template || typeof template !== "object") return [];
  return Object.values(template).flatMap(placeholders);
};
const isKnown = (name) =>
  PLAIN.test(name) || BODY.test(name) || HEADER.test(name);
const render = (template, event) => {
  const budget = { left: MAX_FILLED };
  const charge = (value) => {
    if (value == null) return;
    budget.left -=
      typeof value === "object"
        ? JSON.stringify(value).length
        : String(value).length;
    if (budget.left < 0) throw new TemplateTooLargeError();
  };
  const renderNode = (node) => {
    if (typeof node === "string") {
      const exact = node.match(/^\{\{\s*([^{}]+?)\s*\}\}$/);
      if (exact) {
        const value = resolveField(exact[1], event);
        charge(value);
        return value ?? null;
      }
      return node.replace(PLACEHOLDER, (_, name) => {
        const value = resolveField(name, event);
        charge(value);
        if (value == null) return "";
        return typeof value === "object"
          ? JSON.stringify(value)
          : String(value);
      });
    }
    if (Array.isArray(node)) return node.map(renderNode);
    if (!node || typeof node !== "object") return node;
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => [key, renderNode(value)]),
    );
  };
  return renderNode(template);
};
module.exports = { placeholders, isKnown, render, TemplateTooLargeError };
