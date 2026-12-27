const Router = require("@koa/router");
const { z } = require("zod");
const { sequelize, Endpoint, Destination } = require("../models");
const auth = require("../middleware/auth");
const idempotency = require("../middleware/idempotency");
const requireVerified = require("../middleware/requireVerified");
const validate = require("../middleware/validate");
const { checkUrl, SsrfError } = require("../services/ssrf");
const { replayMissed } = require("../services/replay");
const { BLOCKED_CUSTOM_HEADERS } = require("../services/outbound");
const { AppError } = require("../utils");
const { placeholders, isKnown } = require("../utils/template");

const router = new Router({ sensitive: true });
router.use(auth.withApiToken);

const condition = z
  .strictObject({
    field: z
      .string()
      .regex(
        /^(method|header\.[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}|body(\.[^.\s]{1,100}){1,10})$/,
        "Use method, header.<name> or body.<path>",
      ),
    op: z.enum(["equals", "not_equals", "exists"]),
    value: z
      .union([z.string().max(500), z.number().finite(), z.boolean()])
      .optional(),
  })
  .refine(({ op, value }) => (op === "exists") === (value === undefined), {
    path: ["value"],
    message: "Needed for is and is not, not allowed for exists",
  })
  .refine(
    ({ field }) =>
      ![
        "header.authorization",
        "header.proxy-authorization",
        "header.cookie",
      ].includes(field.toLowerCase()),
    {
      path: ["field"],
      message: "This header is not stored, so it cannot be used in a filter",
    },
  );

const template = z.unknown().superRefine((value, ctx) => {
  const fail = (message) => ctx.addIssue({ code: "custom", message });
  if (!value || typeof value !== "object") return fail("Object or array");
  const stack = [[value, 1]];
  while (stack.length) {
    const [node, level] = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (level > 20) return fail("At most 20 levels");
    for (const child of Object.values(node)) stack.push([child, level + 1]);
  }
  if (JSON.stringify(value).length > 10000)
    return fail("At most 10,000 characters");
  const names = placeholders(value);
  if (names.length > 30) return fail("At most 30 placeholders");
  const unknown = names.find((name) => !isKnown(name));
  if (unknown) fail(`Unknown placeholder {{${unknown}}}`);
});
const fields = {
  name: z.string().trim().min(1).max(100),
  url: z.string().trim().min(1).max(2048),
  customHeaders: z.record(
    z
      .string()
      .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/)
      .refine((name) => !BLOCKED_CUSTOM_HEADERS.has(name.toLowerCase())),
    z
      .string()
      .max(1000)
      .regex(/^[\t\x20-\x7e]*$/),
  ),
  filter: z.array(condition).max(10),
  forwardPath: z.boolean(),
  template,
  timeoutMs: z.number().int().min(1000).max(30000),
};

const assertUrlAllowed = (url) =>
  checkUrl(url).catch((err) => {
    if (!(err instanceof SsrfError)) throw err;
    throw new AppError(
      "VALIDATION_FAILED",
      422,
      "Destination URL is not allowed",
      [{ path: "body.url", message: err.message }],
    );
  });

router.get(
  "/endpoints/:id/destinations",
  validate({ params: validate.idParams }),
  async (ctx) => {
    const endpoint = await Endpoint.getOwned(
      ctx.state.workspace.id,
      ctx.state.params.id,
    );
    const destinations = await Destination.findAll({
      where: { endpointId: endpoint.id },
      order: [["id", "ASC"]],
    });
    ctx.body = destinations.map((destination) => destination.present());
  },
);

router.post(
  "/endpoints/:id/destinations",
  requireVerified,
  validate({
    params: validate.idParams,
    body: z.object({
      name: fields.name,
      url: fields.url,
      customHeaders: fields.customHeaders.optional(),
      filter: fields.filter.optional(),
      forwardPath: fields.forwardPath.optional(),
      template: fields.template.optional(),
      timeoutMs: fields.timeoutMs.optional(),
    }),
  }),
  async (ctx) => {
    const workspace = ctx.state.workspace;
    const endpoint = await Endpoint.getOwned(workspace.id, ctx.state.params.id);
    await assertUrlAllowed(ctx.state.body.url);
    const signingSecret = Destination.generateSecret();
    const destination = await sequelize.transaction(async (transaction) => {
      await workspace.reload({ transaction, lock: transaction.LOCK.UPDATE });
      if (
        (await Destination.count({
          where: { endpointId: endpoint.id },
          transaction,
        })) >= workspace.maxDestinations
      )
        throw new AppError("QUOTA_EXCEEDED", 422, "Destination limit reached");
      return Destination.create(
        {
          ...ctx.state.body,
          endpointId: endpoint.id,
          signingSecret: Destination.encryptSecret(signingSecret),
        },
        { transaction },
      );
    });
    ctx.status = 201;
    ctx.body = { ...destination.present(), signingSecret };
  },
);

router.patch(
  "/destinations/:id",
  validate({
    params: validate.idParams,
    body: z.object({
      name: fields.name.optional(),
      url: fields.url.optional(),
      customHeaders: fields.customHeaders.nullable().optional(),
      filter: fields.filter.nullable().optional(),
      forwardPath: fields.forwardPath.optional(),
      template: fields.template.nullable().optional(),
      timeoutMs: fields.timeoutMs.optional(),
      isActive: z.boolean().optional(),
    }),
  }),
  async (ctx) => {
    const destination = await Destination.getOwned(
      ctx.state.workspace.id,
      ctx.state.params.id,
    );
    const { url } = ctx.state.body;
    if (url && url !== destination.url) await assertUrlAllowed(url);
    const update = { ...ctx.state.body };
    if (update.isActive && !destination.isActive) {
      update.failingSince = null;
      update.alertedAt = null;
    }
    await destination.update(update);
    ctx.body = destination.present();
  },
);

router.delete(
  "/destinations/:id",
  validate({ params: validate.idParams }),
  async (ctx) => {
    const destination = await Destination.getOwned(
      ctx.state.workspace.id,
      ctx.state.params.id,
    );
    await destination.destroy();
    ctx.status = 204;
  },
);

router.post(
  "/destinations/:id/rotate-secret",
  validate({ params: validate.idParams }),
  async (ctx) => {
    const destination = await Destination.getOwned(
      ctx.state.workspace.id,
      ctx.state.params.id,
    );
    const signingSecret = Destination.generateSecret();
    await destination.update({
      signingSecret: Destination.encryptSecret(signingSecret),
    });
    ctx.body = { id: destination.publicId, signingSecret };
  },
);

router.post(
  "/destinations/:id/replay-missed",
  requireVerified,
  validate({ params: validate.idParams }),
  idempotency,
  async (ctx) => {
    const destination = await Destination.getOwned(
      ctx.state.workspace.id,
      ctx.state.params.id,
    );
    const result = await replayMissed(ctx.state.workspace.id, destination);
    ctx.status = 202;
    ctx.body = result;
  },
);

module.exports = router;
