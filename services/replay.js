const { QueryTypes } = require("sequelize");
const { sequelize, Delivery } = require("../models");
const { connection, enqueueDeliveries } = require("./queue");
const { AppError } = require("../utils");

const HOURLY_LIMIT = 100;
const MISSED_BATCH = 1000;
const MISSED_HOURLY_LIMIT = 5000;

const checkQuota = async (
  workspaceId,
  deliveries,
  name = "replays",
  limit = HOURLY_LIMIT,
) => {
  const hour = new Date().toISOString().slice(0, 13).replace(/\D/g, "");
  const key = `${name}:${workspaceId}:${hour}`;
  const [[, count]] = await connection
    .multi()
    .incrby(key, deliveries)
    .expire(key, 3600)
    .exec();
  if (count > limit) {
    await connection.decrby(key, deliveries);
    throw new AppError(
      "RATE_LIMITED",
      429,
      "Replay limit reached for this hour",
      undefined,
      3600 - (Math.floor(Date.now() / 1000) % 3600),
    );
  }
};

const createReplays = async (workspaceId, replays) => {
  await checkQuota(workspaceId, replays.length);
  const created = await Delivery.bulkCreate(
    replays.map(({ eventId, destinationId, replayOfId = null }) => ({
      eventId,
      destinationId,
      replayOfId,
      trigger: "manual",
      status: "pending",
      nextAttemptAt: new Date(),
    })),
  );
  await enqueueDeliveries(created);
  const deliveries = await Delivery.findAll({
    where: { id: created.map(({ id }) => id) },
    include: Delivery.PRESENT_INCLUDE,
    order: [["id", "ASC"]],
  });
  return deliveries.map((delivery) => delivery.present());
};

const replayMissed = async (workspaceId, destination) => {
  const { created, hasMore } = await sequelize.transaction(
    async (transaction) => {
      await destination.reload({
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!destination.isActive)
        throw new AppError(
          "VALIDATION_FAILED",
          422,
          "Turn the destination on before replaying",
        );
      const rows = await sequelize.query(
        `SELECT e.id FROM events e
JOIN destinations ds ON ds.id = :destinationId
WHERE e.endpoint_id = ds.endpoint_id
  AND e.received_at >= ds.created_at
  AND JSON_CONTAINS_PATH(e.headers, 'one', '$."x-relay-delivery-id"') = 0
  AND NOT EXISTS (
    SELECT 1 FROM deliveries d
    WHERE d.event_id = e.id AND d.destination_id = ds.id AND d.status <> 'failed'
  )
ORDER BY e.received_at, e.id
LIMIT :limit`,
        {
          replacements: {
            destinationId: destination.id,
            limit: MISSED_BATCH + 1,
          },
          type: QueryTypes.SELECT,
          transaction,
        },
      );
      const ids = rows.slice(0, MISSED_BATCH).map(({ id }) => id);
      if (!ids.length) return { created: [], hasMore: false };
      await checkQuota(
        workspaceId,
        ids.length,
        "missed-replays",
        MISSED_HOURLY_LIMIT,
      );
      const deliveries = await Delivery.bulkCreate(
        ids.map((eventId) => ({
          eventId,
          destinationId: destination.id,
          trigger: "manual",
          status: "pending",
          nextAttemptAt: new Date(),
        })),
        { transaction },
      );
      return { created: deliveries, hasMore: rows.length > MISSED_BATCH };
    },
  );
  if (created.length) await enqueueDeliveries(created);
  return { replayed: created.length, hasMore };
};

module.exports = { createReplays, replayMissed };
