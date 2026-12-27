const http = require("http");
const https = require("https");
const { setTimeout: sleep } = require("timers/promises");
const { parseArgs } = require("util");

const USAGE =
  "usage: RELAY_TOKEN=rly_... npm run listen -- <endpoint id> <local url> [--api <relay url>]";
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const OVERLAP_MS = 10000;
const RETRY_MS = 5000;
const FORWARD_TIMEOUT_MS = 30000;
const DROPPED_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "content-length",
  "cookie",
  "authorization",
]);
const REFUSED = {
  401: "The API token is not valid",
  403: "The workspace is not active",
  404: "Endpoint not found",
};

const PARENT_SEGMENT = /(^|[\\/])\.\.([\\/]|$)/;

const printable = (text) => String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, "?");

const forward = (event, target) =>
  new Promise((resolve) => {
    const startedAt = Date.now();
    const finish = (result) =>
      resolve({ ...result, ms: Date.now() - startedAt });
    if (
      PARENT_SEGMENT.test(
        event.path.replace(/%(2e|2f|5c)/gi, decodeURIComponent),
      )
    )
      return finish({ error: "not sent, the path contains .." });
    const { protocol, hostname, port, pathname, search } = new URL(target);
    const path =
      event.path === "/" ? pathname : pathname.replace(/\/+$/, "") + event.path;
    const query = [search.slice(1), event.queryString]
      .filter(Boolean)
      .join("&");
    const body = Buffer.from(event.body ?? "", "base64");
    try {
      const req = (protocol === "https:" ? https : http).request(
        {
          hostname: hostname.replace(/^\[|\]$/g, ""),
          port,
          path: query ? `${path}?${query}` : path,
          method: event.method,
          timeout: FORWARD_TIMEOUT_MS,
          headers: {
            ...Object.fromEntries(
              Object.entries(event.headers).filter(
                ([name]) =>
                  !DROPPED_HEADERS.has(name) && !name.startsWith("proxy-"),
              ),
            ),
            "x-relay-event-id": event.id,
            ...(body.length && { "content-length": body.length }),
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => finish({ status: res.statusCode }));
          res.on("error", (err) => finish({ error: err.message }));
        },
      );
      req.on("timeout", () => req.destroy(new Error("no answer in 30 s")));
      req.on("error", (err) => finish({ error: err.message || err.code }));
      req.end(body);
    } catch (err) {
      finish({ error: err.message });
    }
  });

const listen = async ({
  api,
  token,
  endpointId,
  target,
  signal,
  intervalMs = 1000,
  log = console.log,
}) => {
  const get = async (path) => {
    for (;;) {
      const res = await fetch(`${api}/api/v1${path}`, {
        headers: { authorization: `Bearer ${token}` },
        signal,
      }).catch((err) => {
        if (signal?.aborted) throw err;
      });
      if (res?.ok) return res.json();
      if (res && REFUSED[res.status])
        throw Object.assign(new Error(REFUSED[res.status]), {
          status: res.status,
        });
      if (res && res.status < 500 && res.status !== 429)
        throw new Error(`RELAY answered ${res.status}`);
      const waitMs = Number(res?.headers.get("retry-after")) * 1000 || RETRY_MS;
      log(`RELAY is not available, trying again in ${waitMs / 1000} s`);
      await sleep(waitMs, undefined, { signal });
    }
  };

  const seen = new Set();
  let since = 0;
  const unseen = async () => {
    const found = [];
    let cursor;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { items, nextCursor } = await get(
        `/endpoints/${encodeURIComponent(endpointId)}/events?limit=${PAGE_SIZE}${cursor ? `&cursor=${cursor}` : ""}`,
      );
      found.push(...items.filter(({ id }) => !seen.has(id)));
      const oldest = items.at(-1);
      if (!nextCursor || Date.parse(oldest.receivedAt) < since - OVERLAP_MS)
        return found;
      cursor = nextCursor;
    }
    log("Too many new events at once, skipped the older ones");
    return found;
  };

  const { items } = await get(
    `/endpoints/${encodeURIComponent(endpointId)}/events?limit=${PAGE_SIZE}`,
  );
  for (const { id } of items) seen.add(id);
  if (items.length) since = Date.parse(items[0].receivedAt);
  log(`Waiting for events of ${endpointId}, sending them to ${target}`);

  while (!signal?.aborted) {
    const events = (await unseen()).filter(
      ({ receivedAt }) => Date.parse(receivedAt) >= since - OVERLAP_MS,
    );
    for (const { id, receivedAt } of events.reverse()) {
      seen.add(id);
      since = Math.max(since, Date.parse(receivedAt));
      const event = await get(`/events/${id}`).catch((err) => {
        if (err.status !== 404) throw err;
      });
      if (!event) continue;
      const { status, error, ms } = await forward(event, target);
      log(
        printable(
          `${event.method} ${event.path} -> ${status ?? error} (${ms} ms)`,
        ),
      );
    }
    await sleep(intervalMs, undefined, { signal });
  }
};

const main = async () => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { api: { type: "string" } },
  });
  const [endpointId, target] = positionals;
  const api = (
    values.api ||
    process.env.RELAY_API_URL ||
    "http://localhost:3000"
  ).replace(/\/+$/, "");
  if (
    positionals.length !== 2 ||
    !endpointId.startsWith("ep_") ||
    ![target, api].every((url) => /^https?:$/.test(URL.parse(url)?.protocol))
  )
    throw new Error(USAGE);
  const token = process.env.RELAY_TOKEN;
  if (!token) throw new Error("Set RELAY_TOKEN to an API token");
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  await listen({
    api,
    token,
    endpointId,
    target,
    signal: controller.signal,
  }).catch((err) => {
    if (!controller.signal.aborted) throw err;
  });
};

if (require.main === module)
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });

module.exports = { listen, forward };
