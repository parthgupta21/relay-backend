const Router = require("@koa/router");
const { z } = require("zod");
const {
  sequelize,
  User,
  WorkspaceMember,
  WorkspaceInvite,
  Session,
  AuditLog,
} = require("../models");
const auth = require("../middleware/auth");
const rateLimit = require("../middleware/rateLimit");
const requireOwner = require("../middleware/requireOwner");
const requireVerified = require("../middleware/requireVerified");
const validate = require("../middleware/validate");
const email = require("../services/email");
const { disconnectSession, disconnectUser } = require("../services/realtime");
const { AppError, sha256 } = require("../utils");
const { emailField, me } = require("./auth");

const MAX_MEMBERS = 10;

const router = new Router({ prefix: "/members", sensitive: true });
router.use(auth);

const audit = (ctx, action, meta, workspaceId = ctx.state.workspace.id) =>
  AuditLog.record(action, {
    workspaceId,
    actorUserId: ctx.state.user.id,
    ip: ctx.ip,
    meta,
  });

const removeMember = async (workspaceId, userId) => {
  const removed = await WorkspaceMember.destroy({
    where: { workspaceId, userId },
  });
  if (!removed) return false;
  await Session.update(
    { workspaceId: null },
    { where: { workspaceId, userId } },
  );
  await disconnectUser(userId);
  return true;
};

router.get("/", async (ctx) => {
  const { workspace, role } = ctx.state;
  const [owner, members, invites] = await Promise.all([
    workspace.getOwner(),
    WorkspaceMember.findAll({
      where: { workspaceId: workspace.id },
      include: [{ association: "user" }],
      order: [
        ["createdAt", "ASC"],
        ["userId", "ASC"],
      ],
    }),
    role === "owner"
      ? WorkspaceInvite.scope("open").findAll({
          where: { workspaceId: workspace.id },
          order: [["id", "ASC"]],
        })
      : [],
  ]);
  ctx.body = {
    owner: { id: owner.publicId, email: owner.email },
    members: members.map(({ user, createdAt }) => ({
      id: user.publicId,
      email: user.email,
      joinedAt: createdAt,
    })),
    invites: invites.map((invite) => invite.present()),
  };
});

router.post(
  "/invites",
  requireOwner,
  requireVerified,
  rateLimit("invite", "INVITE_RATE_PER_MINUTE", 5),
  validate({ body: z.object({ email: emailField }) }),
  async (ctx) => {
    const { user, workspace } = ctx.state;
    const { email: address } = ctx.state.body;
    const { invite, token } = await sequelize.transaction(
      async (transaction) => {
        await workspace.reload({ transaction, lock: transaction.LOCK.UPDATE });
        const members = await WorkspaceMember.findAll({
          where: { workspaceId: workspace.id },
          include: [{ association: "user" }],
          transaction,
        });
        if (
          [user, ...members.map((m) => m.user)].some((u) => u.email === address)
        )
          throw new AppError("CONFLICT", 409, "Already in this workspace");
        const invites = await WorkspaceInvite.scope("open").findAll({
          where: { workspaceId: workspace.id },
          transaction,
        });
        const taken =
          members.length + invites.filter((i) => i.email !== address).length;
        if (taken >= MAX_MEMBERS)
          throw new AppError("QUOTA_EXCEEDED", 422, "Member limit reached");
        return WorkspaceInvite.issue(workspace.id, address, transaction);
      },
    );
    await audit(ctx, "member.invited", { inviteId: invite.publicId });
    email.sendInvite(address, { ownerEmail: user.email, token });
    ctx.status = 201;
    ctx.body = invite.present();
  },
);

router.delete(
  "/invites/:id",
  requireOwner,
  validate({ params: validate.idParams }),
  async (ctx) => {
    const { id } = ctx.state.params;
    const removed = await WorkspaceInvite.destroy({
      where: { publicId: id, workspaceId: ctx.state.workspace.id },
    });
    if (!removed) throw new AppError("NOT_FOUND", 404, "Invitation not found");
    await audit(ctx, "member.invite_revoked", { inviteId: id });
    ctx.status = 204;
  },
);

router.post(
  "/accept",
  rateLimit("invite-accept", "AUTH_RATE_PER_MINUTE", 10),
  validate({ body: z.object({ token: z.string().min(1).max(200) }) }),
  async (ctx) => {
    const { user, session } = ctx.state;
    const workspace = await sequelize.transaction(async (transaction) => {
      const invite = await WorkspaceInvite.scope("open").findOne({
        where: { tokenHash: sha256(ctx.state.body.token), email: user.email },
        include: [{ association: "workspace" }],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!user.emailVerifiedAt || invite?.workspace.status !== "active")
        throw new AppError(
          "VALIDATION_FAILED",
          422,
          "This invitation is not valid for your account",
        );
      await WorkspaceMember.findOrCreate({
        where: { workspaceId: invite.workspaceId, userId: user.id },
        transaction,
      });
      await invite.destroy({ transaction });
      return invite.workspace;
    });
    await session.update({ workspaceId: workspace.id });
    await audit(ctx, "member.joined", { userId: user.publicId }, workspace.id);
    await disconnectSession(ctx.cookies.get("relay_sid"));
    ctx.body = me(user, workspace, "member");
  },
);

router.post("/leave", async (ctx) => {
  const { user, workspace, role } = ctx.state;
  if (role === "owner")
    throw new AppError("VALIDATION_FAILED", 422, "The owner cannot leave");
  await removeMember(workspace.id, user.id);
  await audit(ctx, "member.left", { userId: user.publicId });
  ctx.status = 204;
});

router.delete(
  "/:id",
  requireOwner,
  validate({ params: validate.idParams }),
  async (ctx) => {
    const { id } = ctx.state.params;
    const user = await User.findOne({ where: { publicId: id } });
    if (!user || !(await removeMember(ctx.state.workspace.id, user.id)))
      throw new AppError("NOT_FOUND", 404, "Member not found");
    await audit(ctx, "member.removed", { userId: id });
    ctx.status = 204;
  },
);

module.exports = router;
