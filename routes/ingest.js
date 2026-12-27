const Router = require("@koa/router");
const { getRawBody } = require("raw-body");
const { Op, UniqueConstraintError } = require("sequelize");
const {
  sequelize,
  Endpoint,
  Event,
  Destination,
  Delivery,
} = require("../models");
const rateLimit = require("../middleware/rateLimit");
const { enqueueDeliveries } = require("../services/queue");
const { publish } = require("../services/realtime");
const { limitIngest, reserveEvent } = require("../services/usage");
const { matchesFilter } = require("../utils/filter");
const { decryptSecret } = require("../utils/secretBox");
const { isSigned } = require("../utils/webhookSignature");
const { AppError, ipToBytes, sha256 } = require("../utils");

const REDACTED_HEADERS = ["authorization", "proxy-authorization", "cookie"];

const MAX_JSON_NAME_BYTES = 65535;

const unstorable = (value, level = 0) =>
  level > 99 ||
  (typeof value === "string" && !value.isWellFormed()) ||
  (value !== null &&
    typeof value === "object" &&
    Object.entries(value).some(
      ([name, child]) =>
        !name.isWellFormed() ||
        Buffer.byteLength(name) > MAX_JSON_NAME_BYTES ||
        unstorable(child, level + 1),
    ));

const exactKey = (value) =>
  value.length > 255 ? sha256(value).toString("hex") : value || null;

const router = new Router({ sensitive: true });
router.use(rateLimit("ingest", "INGEST_IP_RATE_PER_MINUTE", 1200));

router.all("/h/:slug{/*rest}", async (ctx) => {
  if (ctx.method === "OPTIONS") {
    ctx.status = 204;
    return;
  }
  if (ctx.method.length > 10)
    throw new AppError("METHOD_NOT_ALLOWED", 405, "Method not allowed");
  const { slug } = ctx.params;
  const endpoint = await Endpoint.findOne({
    where: { slug, isActive: true },
    include: [
      { association: "workspace", where: { status: "active" }, required: true },
    ],
  });
  if (!endpoint) throw new AppError("NOT_FOUND", 404, "Not found");
  await limitIngest(endpoint);

  const raw = await getRawBody(ctx.req, {
    limit: endpoint.workspace.maxBodyBytes,
  }).catch((err) => {
    if (err.type === "entity.too.large")
      throw new AppError("PAYLOAD_TOO_LARGE", 413, "Payload too large");
    throw err;
  });

  if (
    endpoint.verification &&
    !isSigned(
      endpoint.verification,
      decryptSecret(endpoint.verificationSecret),
      ctx.headers,
      raw,
    )
  ) {
    await Endpoint.update(
      { lastRefusedAt: new Date() },
      {
        where: {
          id: endpoint.id,
          lastRefusedAt: {
            [Op.or]: [null, { [Op.lt]: new Date(Date.now() - 60000) }],
          },
        },
      },
    );
    throw new AppError(
      "INVALID_SIGNATURE",
      401,
      "The webhook signature is missing or wrong",
    );
  }

  const contentType = ctx.get("content-type") || null;
  let bodyJson = null;
  if (raw.length && contentType && /json/i.test(contentType)) {
    try {
      const parsed = JSON.parse(raw.toString("utf8"));
      if (!unstorable(parsed)) bodyJson = parsed;
    } catch {}
  }
  const headers = { ...ctx.headers };
  for (const name of REDACTED_HEADERS)
    if (name in headers) headers[name] = "[redacted]";
  const idempotencyKey = endpoint.idempotencyHeader
    ? exactKey(ctx.get(endpoint.idempotencyHeader))
    : null;

  const releaseQuota = await reserveEvent(endpoint);
  try {
    const { event, deliveries } = await sequelize.transaction(
      async (transaction) => {
        const event = await Event.create(
          {
            endpointId: endpoint.id,
            method: ctx.method,
            path: ctx.path.slice(`/h/${slug}`.length).slice(0, 2048) || "/",
            queryString: ctx.querystring || null,
            headers,
            contentType: contentType && contentType.slice(0, 255),
            body: raw.length ? raw : null,
            bodyJson,
            bodySize: raw.length,
            sourceIp: ipToBytes(ctx.ip),
            idempotencyKey,
            receivedAt: new Date(),
          },
          { transaction },
        );
        const destinations = ctx.get("x-relay-delivery-id")
          ? []
          : await Destination.findAll({
              where: { endpointId: endpoint.id, isActive: true },
              transaction,
            });
        const deliveries = await Delivery.bulkCreate(
          destinations.map((destination) => {
            const matches = matchesFilter(destination.filter, {
              method: ctx.method,
              headers,
              bodyJson,
            });
            return {
              eventId: event.id,
              destinationId: destination.id,
              trigger: "auto",
              status: matches ? "pending" : "filtered",
              nextAttemptAt: matches ? new Date() : null,
              completedAt: matches ? null : new Date(),
            };
          }),
          { transaction },
        );
        return { event, deliveries };
      },
    );
    await publish(endpoint.workspace.id, "event.created", {
      endpointId: endpoint.publicId,
      eventId: event.publicId,
    });
    const pending = deliveries.filter(({ status }) => status === "pending");
    if (pending.length) await enqueueDeliveries(pending);
    ctx.body = { id: event.publicId, duplicate: false };
  } catch (err) {
    await releaseQuota();
    if (!(err instanceof UniqueConstraintError) || !idempotencyKey) throw err;
    const existing = await Event.findOne({
      where: { endpointId: endpoint.id, idempotencyKey },
      attributes: ["publicId"],
    });
    ctx.body = { id: existing.publicId, duplicate: true };
  }
});

module.exports = router;
