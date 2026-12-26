const { connection } = require("./queue");

const SLOT_MS = 60000;
const PREFIX = process.env.NODE_ENV === "test" ? "test:" : "";

connection.defineCommand("acquireOrPark", {
  numberOfKeys: 4,
  lua: `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', ARGV[1])
local parked
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then
  parked = KEYS[3]
elseif redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[3]) then
  parked = KEYS[4]
end
if parked then
  redis.call('ZADD', parked, 'NX', ARGV[1], ARGV[6])
  return 0
end
redis.call('ZADD', KEYS[1], ARGV[4], ARGV[5])
redis.call('ZADD', KEYS[2], ARGV[4], ARGV[5])
redis.call('ZREM', KEYS[3], ARGV[6])
redis.call('ZREM', KEYS[4], ARGV[6])
return 1
`,
});

connection.defineCommand("releaseAndPop", {
  numberOfKeys: 4,
  lua: `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
local woken = {}
local dst = redis.call('ZPOPMIN', KEYS[3], 1)
if dst[1] then table.insert(woken, dst[1]) end
local ws = redis.call('ZPOPMIN', KEYS[4], 1)
if ws[1] then table.insert(woken, ws[1]) end
return woken
`,
});

connection.defineCommand("parkedBehindFullCap", {
  numberOfKeys: 4,
  lua: `
if redis.call('ZSCORE', KEYS[3], ARGV[4]) and redis.call('ZCOUNT', KEYS[1], ARGV[1], '+inf') >= tonumber(ARGV[2]) then
  return 1
end
if redis.call('ZSCORE', KEYS[4], ARGV[4]) and redis.call('ZCOUNT', KEYS[2], ARGV[1], '+inf') >= tonumber(ARGV[3]) then
  return 1
end
return 0
`,
});

const keys = ({ destinationId, workspaceId }) => [
  `${PREFIX}sem:dst:${destinationId}`,
  `${PREFIX}sem:ws:${workspaceId}`,
  `${PREFIX}park:dst:${destinationId}`,
  `${PREFIX}park:ws:${workspaceId}`,
];

const caps = () => [
  Number(process.env.DESTINATION_CONCURRENCY) || 5,
  Number(process.env.WORKSPACE_CONCURRENCY) || 20,
];

const acquire = async (scope, jobId, deliveryId) => {
  const now = Date.now();
  return (
    (await connection.acquireOrPark(
      ...keys(scope),
      now,
      ...caps(),
      now + SLOT_MS,
      jobId,
      deliveryId,
    )) === 1
  );
};

const release = async (scope, jobId) =>
  connection.releaseAndPop(...keys(scope), jobId);

const isParked = async (scope, deliveryId) =>
  (await connection.parkedBehindFullCap(
    ...keys(scope),
    Date.now(),
    ...caps(),
    deliveryId,
  )) === 1;

module.exports = { acquire, release, isParked };
