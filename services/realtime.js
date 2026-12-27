const IORedis = require("ioredis");
const { Server } = require("socket.io");
const { Session } = require("../models");
const { connection } = require("./queue");
const { isAllowedOrigin } = require("../middleware/originCheck");
const { sha256 } = require("../utils");

const CHANNEL = process.env.NODE_ENV === "test" ? "test:realtime" : "realtime";

const send = async (message) => {
  if (connection.status !== "ready")
    return console.warn("realtime publish skipped, redis not ready");
  await connection
    .publish(CHANNEL, JSON.stringify(message))
    .catch((err) => console.warn("realtime publish failed", err.message));
};

const publish = (workspaceId, type, data) => send({ workspaceId, type, data });

const sessionRoom = (token) => `session:${sha256(token).toString("hex")}`;

const disconnectSession = (token) => send({ disconnect: sessionRoom(token) });

const disconnectWorkspace = (workspaceId) =>
  send({ disconnect: `ws:${workspaceId}` });

const disconnectUser = (userId) => send({ disconnect: `user:${userId}` });

const attach = (server) => {
  const io = new Server(server, {
    allowRequest: (req, callback) =>
      callback(null, isAllowedOrigin(req.headers.origin)),
  });

  io.use(async (socket, next) => {
    const token = socket.handshake.headers.cookie?.match(
      /(?:^|;\s*)relay_sid=([^;]+)/,
    )?.[1];
    let session;
    try {
      session = token && (await Session.findActive(token));
    } catch (err) {
      console.warn("realtime auth failed", err.message);
      return next(new Error("SERVICE_UNAVAILABLE"));
    }
    if (!session) return next(new Error("UNAUTHENTICATED"));
    if (session.activeWorkspace.status !== "active")
      return next(new Error("FORBIDDEN"));
    socket.join([
      `ws:${session.activeWorkspace.id}`,
      `user:${session.userId}`,
      sessionRoom(token),
    ]);
    socket.data.expiresAt = session.expiresAt;
    next();
  });

  io.on("connection", (socket) => {
    const timer = setTimeout(
      () => socket.disconnect(true),
      socket.data.expiresAt - Date.now(),
    );
    socket.once("disconnect", () => clearTimeout(timer));
  });

  const subscriber = new IORedis(process.env.REDIS_URL, {
    maxRetriesPerRequest: null,
  });
  subscriber.on("error", (err) =>
    console.warn("realtime subscriber error", err.message),
  );
  subscriber.on("message", (_channel, message) => {
    const { workspaceId, type, data, disconnect: room } = JSON.parse(message);
    if (room) return io.in(room).disconnectSockets(true);
    io.to(`ws:${workspaceId}`).emit(type, data);
  });
  subscriber
    .subscribe(CHANNEL)
    .catch((err) => console.warn("realtime subscribe failed", err.message));

  return {
    close: () => {
      subscriber.disconnect();
      return io.close();
    },
  };
};

module.exports = {
  publish,
  attach,
  disconnectSession,
  disconnectWorkspace,
  disconnectUser,
};
