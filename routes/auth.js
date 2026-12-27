const Router = require("@koa/router");
const { z } = require("zod");
const {
  sequelize,
  User,
  Workspace,
  WorkspaceMember,
  Session,
  ApiToken,
  EmailToken,
  AuditLog,
} = require("../models");
const auth = require("../middleware/auth");
const rateLimit = require("../middleware/rateLimit");
const validate = require("../middleware/validate");
const {
  disconnectSession,
  disconnectUser,
  disconnectWorkspace,
} = require("../services/realtime");
const email = require("../services/email");
const { connection } = require("../services/queue");
const { PREFIX } = require("../services/usage");
const { AppError, sha256 } = require("../utils");

const router = new Router({ prefix: "/auth", sensitive: true });
const limitAuth = rateLimit("auth", "AUTH_RATE_PER_MINUTE", 10);

const signupMailDue = (address) =>
  connection
    .set(
      `${PREFIX}signup-mail:${sha256(address).toString("hex")}`,
      1,
      "PX",
      EmailToken.COOLDOWN_MS,
      "NX",
    )
    .catch((err) => {
      console.warn("signup mail cooldown failed", err.message);
      return true;
    });

const emailField = z.string().trim().toLowerCase().pipe(z.email().max(255));
const newPassword = z.string().min(10).max(256);
const tokenField = z.string().min(1).max(200);

const CHECK_INBOX = { message: "Check your inbox to verify your email." };

const me = (user, workspace, role = "owner") => ({
  user: {
    id: user.publicId,
    email: user.email,
    emailVerified: Boolean(user.emailVerifiedAt),
    isOperator: user.isOperator,
  },
  workspace: {
    id: workspace.publicId,
    status: workspace.status,
    role,
    limits: workspace.limits(),
  },
});

const startSession = async (ctx, user) => {
  const token = await Session.start(user.id);
  ctx.cookies.set("relay_sid", token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: Session.TTL_MS,
  });
};

router.post(
  "/register",
  limitAuth,
  validate({ body: z.object({ email: emailField, password: newPassword }) }),
  async (ctx) => {
    const { email: address, password } = ctx.state.body;
    if (address.endsWith("@deleted.invalid"))
      throw new AppError("VALIDATION_FAILED", 422, "Invalid email", [
        { path: "body.email", message: "Invalid email" },
      ]);
    const created = await User.register(address, password);
    if (created) email.sendVerification(address, created.token);
    else if (await signupMailDue(address)) email.sendSignupAttempt(address);
    ctx.status = 202;
    ctx.body = CHECK_INBOX;
  },
);

router.post(
  "/verify-email",
  limitAuth,
  validate({ body: z.object({ token: tokenField }) }),
  async (ctx) => {
    const userId = await sequelize.transaction(async (transaction) => {
      const id = await EmailToken.consume(
        ctx.state.body.token,
        "verify",
        transaction,
      );
      if (!id)
        throw new AppError(
          "VALIDATION_FAILED",
          422,
          "Invalid or expired token",
        );
      await User.update(
        { emailVerifiedAt: new Date() },
        { where: { id }, transaction },
      );
      return id;
    });
    const user = await User.findByPk(userId, {
      include: [{ association: "workspace" }],
    });
    ctx.body = me(user, user.workspace);
  },
);

router.post(
  "/resend-verification",
  limitAuth,
  validate({ body: z.object({ email: emailField }) }),
  async (ctx) => {
    const user = await User.findOne({
      where: {
        email: ctx.state.body.email,
        emailVerifiedAt: null,
        deletedAt: null,
      },
    });
    if (user && !(await EmailToken.recentlyIssued(user.id, "verify")))
      email
        .sendVerification(user.email, await EmailToken.issue(user.id, "verify"))
        .catch((err) =>
          console.error("verification email failed", err.message),
        );
    ctx.status = 202;
    ctx.body = CHECK_INBOX;
  },
);

router.post(
  "/login",
  limitAuth,
  validate({
    body: z.object({ email: emailField, password: z.string().min(1).max(256) }),
  }),
  async (ctx) => {
    const { email: address, password } = ctx.state.body;
    const user = await User.authenticate(address, password);
    if (!user?.emailVerifiedAt) {
      await AuditLog.record("login.failed", { ip: ctx.ip });
      throw new AppError(
        "UNAUTHENTICATED",
        401,
        "Invalid email or password, or the email is not verified yet",
      );
    }
    const workspace = await user.getWorkspace();
    await startSession(ctx, user);
    await AuditLog.record("login", {
      workspaceId: workspace.id,
      actorUserId: user.id,
      ip: ctx.ip,
    });
    ctx.body = me(user, workspace);
  },
);

router.post("/logout", async (ctx) => {
  const token = ctx.cookies.get("relay_sid");
  if (token) {
    await Session.destroy({ where: { tokenHash: sha256(token) } });
    await disconnectSession(token);
  }
  ctx.cookies.set("relay_sid", null);
  ctx.status = 204;
});

router.post(
  "/forgot-password",
  limitAuth,
  validate({ body: z.object({ email: emailField }) }),
  async (ctx) => {
    const user = await User.findOne({
      where: { email: ctx.state.body.email, deletedAt: null },
    });
    if (user && !(await EmailToken.recentlyIssued(user.id, "reset")))
      email
        .sendPasswordReset(user.email, await EmailToken.issue(user.id, "reset"))
        .catch((err) => console.error("reset email failed", err.message));
    ctx.status = 202;
    ctx.body = { message: "If the account exists, a reset link was sent." };
  },
);

router.post(
  "/reset-password",
  limitAuth,
  validate({ body: z.object({ token: tokenField, password: newPassword }) }),
  async (ctx) => {
    const { token, password } = ctx.state.body;
    const user = await sequelize.transaction(async (transaction) => {
      const id = await EmailToken.consume(token, "reset", transaction);
      if (!id)
        throw new AppError(
          "VALIDATION_FAILED",
          422,
          "Invalid or expired token",
        );
      const found = await User.findByPk(id, { transaction });
      await found.setPassword(password, transaction);
      await Session.destroy({ where: { userId: id }, transaction });
      await ApiToken.destroy({
        where: { workspaceId: (await found.getWorkspace({ transaction })).id },
        transaction,
      });
      return found;
    });
    const workspace = await user.getWorkspace();
    await AuditLog.record("password.reset", {
      workspaceId: workspace.id,
      actorUserId: user.id,
      ip: ctx.ip,
    });
    await disconnectWorkspace(workspace.id);
    await disconnectUser(user.id);
    ctx.status = 204;
  },
);

router.get("/me", auth, (ctx) => {
  ctx.body = me(ctx.state.user, ctx.state.workspace, ctx.state.role);
});

router.get("/workspaces", auth, async (ctx) => {
  const { user, workspace: active } = ctx.state;
  const memberships = await WorkspaceMember.findAll({
    where: { userId: user.id },
    include: [
      {
        association: "workspace",
        where: { status: "active" },
        required: true,
        include: [{ association: "owner" }],
      },
    ],
    order: [
      ["createdAt", "ASC"],
      ["workspaceId", "ASC"],
    ],
  });
  const present = (workspace, role, ownerEmail) => ({
    id: workspace.publicId,
    role,
    ownerEmail,
    active: workspace.id === active.id,
  });
  ctx.body = {
    items: [
      present(user.workspace, "owner", user.email),
      ...memberships.map(({ workspace }) =>
        present(workspace, "member", workspace.owner.email),
      ),
    ],
  };
});

router.post(
  "/switch-workspace",
  auth,
  validate({ body: z.object({ workspaceId: z.string().min(1).max(30) }) }),
  async (ctx) => {
    const { user, session } = ctx.state;
    const { workspaceId } = ctx.state.body;
    const isOwn = workspaceId === user.workspace.publicId;
    const target = await Workspace.findOne({
      where: { publicId: workspaceId, status: "active" },
    });
    if (
      !target ||
      (!isOwn && !(await WorkspaceMember.findActive(target.id, user.id)))
    )
      throw new AppError("NOT_FOUND", 404, "Workspace not found");
    await session.update({ workspaceId: isOwn ? null : target.id });
    await disconnectSession(ctx.cookies.get("relay_sid"));
    ctx.body = me(user, target, isOwn ? "owner" : "member");
  },
);

module.exports = router;
module.exports.emailField = emailField;
module.exports.me = me;
