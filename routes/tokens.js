const Router = require("@koa/router");
const { z } = require("zod");
const { sequelize, ApiToken, AuditLog } = require("../models");
const auth = require("../middleware/auth");
const requireOwner = require("../middleware/requireOwner");
const requireVerified = require("../middleware/requireVerified");
const validate = require("../middleware/validate");
const { AppError } = require("../utils");

const router = new Router({ prefix: "/tokens", sensitive: true });
router.use(auth, requireOwner);

const audit = (ctx, action, apiToken) =>
  AuditLog.record(action, {
    workspaceId: ctx.state.workspace.id,
    actorUserId: ctx.state.user.id,
    ip: ctx.ip,
    meta: {
      tokenId: apiToken.publicId,
      name: apiToken.name,
      prefix: apiToken.prefix,
    },
  });

router.get("/", async (ctx) => {
  const apiTokens = await ApiToken.findAll({
    where: { workspaceId: ctx.state.workspace.id },
    order: [
      ["createdAt", "DESC"],
      ["id", "DESC"],
    ],
  });
  ctx.body = apiTokens.map((apiToken) => apiToken.present());
});

router.post(
  "/",
  requireVerified,
  validate({
    body: z.object({
      name: z.string().trim().min(1).max(100),
      expiresInDays: z.number().int().min(1).max(365).optional(),
    }),
  }),
  async (ctx) => {
    const { workspace } = ctx.state;
    const { apiToken, token } = await sequelize.transaction(
      async (transaction) => {
        await workspace.reload({ transaction, lock: transaction.LOCK.UPDATE });
        if (
          (await ApiToken.count({
            where: { workspaceId: workspace.id },
            transaction,
          })) >= ApiToken.MAX_PER_WORKSPACE
        )
          throw new AppError("QUOTA_EXCEEDED", 422, "API token limit reached");
        return ApiToken.issue(workspace.id, ctx.state.body, transaction);
      },
    );
    await audit(ctx, "token.created", apiToken);
    ctx.status = 201;
    ctx.body = { ...apiToken.present(), token };
  },
);

router.delete("/:id", validate({ params: validate.idParams }), async (ctx) => {
  const apiToken = await ApiToken.getOwned(
    ctx.state.workspace.id,
    ctx.state.params.id,
  );
  await apiToken.destroy();
  await audit(ctx, "token.revoked", apiToken);
  ctx.status = 204;
});

module.exports = router;
