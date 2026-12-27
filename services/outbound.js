const crypto = require("crypto");
const http = require("http");
const https = require("https");
const { pinnedLookup } = require("./ssrf");
const { render } = require("../utils/template");

const CONNECT_TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 64 * 1024 - 1;
const BLOCKED_CUSTOM_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "host",
  "content-length",
  "cookie",
]);
const DROPPED_HEADERS = new Set([...BLOCKED_CUSTOM_HEADERS, "authorization"]);

const forwardedHeaders = (headers) =>
  Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !DROPPED_HEADERS.has(name) && !name.startsWith("proxy-"),
    ),
  );

const allowedCustomHeaders = (headers) =>
  Object.fromEntries(
    Object.entries(headers ?? {}).filter(
      ([name]) => !BLOCKED_CUSTOM_HEADERS.has(name.toLowerCase()),
    ),
  );

const sign = (secret, prefix, body) =>
  crypto.createHmac("sha256", secret).update(prefix).update(body).digest("hex");

const send = ({ delivery, event, destination, secret, address, url }) =>
  new Promise((resolve) => {
    const startedAt = new Date();
    const transformed = destination.template && event.bodyJson !== null;
    const body = transformed
      ? Buffer.from(JSON.stringify(render(destination.template, event)))
      : event.body || Buffer.alloc(0);
    const timestamp = Math.floor(startedAt.getTime() / 1000);
    const forwarded = forwardedHeaders(event.headers);
    if (transformed) {
      delete forwarded["content-type"];
      delete forwarded["content-encoding"];
    }
    const headers = {
      ...forwarded,
      ...(transformed && { "content-type": "application/json" }),
      ...allowedCustomHeaders(destination.customHeaders),
      "X-Relay-Event-Id": event.publicId,
      "X-Relay-Delivery-Id": delivery.publicId,
      "X-Relay-Attempt": String(delivery.attemptCount),
      "X-Relay-Timestamp": String(timestamp),
      "X-Relay-Signature": `t=${timestamp},v1=${sign(secret, `${timestamp}.`, body)},v2=${sign(secret, `${timestamp}.${event.publicId}.${delivery.publicId}.`, body)}`,
      ...(body.length && { "Content-Length": body.length }),
    };
    let req;
    let connectTimer;
    let totalTimer;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(totalTimer);
      req?.destroy();
      resolve({ startedAt, durationMs: Date.now() - startedAt, ...result });
    };
    const timeout = (message) => () =>
      finish({ outcome: "timeout", errorMessage: message });

    try {
      req = (url.protocol === "https:" ? https : http).request(url, {
        method: event.method,
        headers,
        lookup: pinnedLookup(address),
        agent: false,
      });
    } catch (err) {
      return finish({ outcome: "network_error", errorMessage: err.message });
    }
    connectTimer = setTimeout(timeout("Connect timeout"), CONNECT_TIMEOUT_MS);
    totalTimer = setTimeout(timeout("Total timeout"), destination.timeoutMs);
    req.on("socket", (socket) =>
      socket.once("connect", () => clearTimeout(connectTimer)),
    );
    req.on("error", (err) =>
      finish({
        outcome: "network_error",
        errorMessage: err.message,
      }),
    );
    req.on("response", (res) => {
      const chunks = [];
      let size = 0;
      const done = () =>
        finish({
          outcome:
            res.statusCode >= 200 && res.statusCode < 300
              ? "success"
              : "http_error",
          responseStatus: res.statusCode,
          responseHeaders: res.headers,
          responseBody: Buffer.concat(chunks),
        });
      res.on("data", (chunk) => {
        if (settled) return;
        chunks.push(chunk.subarray(0, MAX_RESPONSE_BYTES - size));
        size += chunk.length;
        if (size >= MAX_RESPONSE_BYTES) done();
      });
      res.on("end", done);
      res.on("error", (err) =>
        finish({ outcome: "network_error", errorMessage: err.message }),
      );
    });
    req.end(body);
  });

module.exports = { send, BLOCKED_CUSTOM_HEADERS };
