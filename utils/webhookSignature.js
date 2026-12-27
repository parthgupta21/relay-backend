const crypto = require("crypto");

const HEX = /^[0-9a-f]{64}$/i;
const FRESH_SECONDS = 300;

const digest = (secret, data) =>
  crypto.createHmac("sha256", secret).update(data).digest();

const same = (expected, actual) =>
  Boolean(actual) &&
  expected.length === actual.length &&
  crypto.timingSafeEqual(expected, actual);

const decode = (value, encoding) => {
  if (encoding === "hex") {
    if (!HEX.test(value)) return null;
    return Buffer.from(value, "hex");
  }
  if (value.length !== 44) return null;
  const bytes = Buffer.from(value, "base64");
  return bytes.length === 32 ? bytes : null;
};

const readHeader = (headers, name) => {
  if (!headers || typeof headers !== "object") return undefined;
  if (Object.hasOwn(headers, name)) return headers[name];
  const lower = name.toLowerCase();
  return Object.hasOwn(headers, lower) ? headers[lower] : undefined;
};

const headerString = (headers, name) => {
  if (typeof name !== "string") return null;
  const value = readHeader(headers, name);
  return typeof value === "string" ? value : null;
};

const prefixed = (name, prefix, encoding, secret, headers, raw) => {
  const value = headerString(headers, name);
  if (value === null || !value.startsWith(prefix)) return false;
  const actual = decode(value.slice(prefix.length), encoding);
  return same(digest(secret, raw), actual);
};

const stripe = (secret, headers, raw) => {
  const value = headerString(headers, "stripe-signature");
  if (value === null) return false;
  let timestamp;
  const signatures = [];
  for (const part of value.split(",")) {
    const index = part.indexOf("=");
    if (index < 1) continue;
    const key = part.slice(0, index).trim();
    const field = part.slice(index + 1).trim();
    if (key === "t") timestamp = field;
    if (key === "v1") signatures.push(field);
  }
  if (!timestamp || !/^\d+$/.test(timestamp)) return false;
  const seconds = Number(timestamp);
  if (!Number.isSafeInteger(seconds)) return false;
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - seconds) > FRESH_SECONDS) return false;
  const expected = digest(
    secret,
    Buffer.concat([Buffer.from(`${timestamp}.`, "utf8"), raw]),
  );
  return signatures.some((signature) =>
    same(expected, decode(signature, "hex")),
  );
};

const hmac = (verification, secret, headers, raw) => {
  if (typeof verification.header !== "string") return false;
  return prefixed(
    verification.header,
    verification.prefix ?? "",
    verification.encoding,
    secret,
    headers,
    raw,
  );
};

const isSigned = (verification, secret, headers, raw) => {
  if (!verification || typeof verification !== "object") return false;
  if (typeof secret !== "string") return false;
  switch (verification.type) {
    case "stripe":
      return stripe(secret, headers, raw);
    case "github":
      return prefixed(
        "x-hub-signature-256",
        "sha256=",
        "hex",
        secret,
        headers,
        raw,
      );
    case "shopify":
      return prefixed(
        "x-shopify-hmac-sha256",
        "",
        "base64",
        secret,
        headers,
        raw,
      );
    case "razorpay":
      return prefixed("x-razorpay-signature", "", "hex", secret, headers, raw);
    case "hmac":
      return hmac(verification, secret, headers, raw);
    default:
      return false;
  }
};

module.exports = { isSigned };
