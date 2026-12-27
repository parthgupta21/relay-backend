const Router = require("@koa/router");
const { Delivery } = require("../models");
const auth = require("../middleware/auth");
const idempotency = require("../middleware/idempotency");
const requireVerified = require("../middleware/requireVerified");
const validate = require("../middleware/validate");
const { createReplays } = require("../services/replay");
const { AppError } = require("../utils");

const router = new Router({ sensitive: true });
router.use(auth.withApiToken);

router.get(
  "/deliveries/:id",
  validate({ params: validate.idParams }),
  async (ctx) => {
    const delivery = await Delivery.getOwned(
      ctx.state.workspace.id,
      ctx.state.params.id,
    );
    ctx.body = {
      ...delivery.present(),
      eventId: delivery.event.publicId,
      attempts: delivery.attempts.map((attempt) => attempt.present()),
    };
  },
);

router.post(
  "/deliveries/:id/replay",
  requireVerified,
  validate({ params: validate.idParams }),
  idempotency,
  async (ctx) => {
    const workspaceId = ctx.state.workspace.id;
    const original = await Delivery.getOwned(workspaceId, ctx.state.params.id);
    if (!original.destination.isActive || original.destination.deletedAt)
      throw new AppError(
        "VALIDATION_FAILED",
        422,
        "The destination is switched off or deleted",
      );
    const [delivery] = await createReplays(workspaceId, [
      {
        eventId: original.eventId,
        destinationId: original.destinationId,
        replayOfId: original.id,
      },
    ]);
    ctx.status = 202;
    ctx.body = { delivery };
  },
);

module.exports = router;
