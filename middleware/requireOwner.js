const { AppError } = require("../utils");

module.exports = (ctx, next) => {
  if (ctx.state.role !== "owner")
    throw new AppError(
      "FORBIDDEN",
      403,
      "Only the workspace owner can do this",
    );
  return next();
};
