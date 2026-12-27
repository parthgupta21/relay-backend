module.exports = {
  up: (queryInterface) =>
    queryInterface.sequelize.query(`
ALTER TABLE endpoints
  ADD COLUMN verification JSON NULL AFTER idempotency_header,
  ADD COLUMN verification_secret VARBINARY(1024) NULL AFTER verification,
  ADD COLUMN last_refused_at DATETIME(3) NULL AFTER verification_secret
`),
  down: async (queryInterface) => {
    await queryInterface.removeColumn("endpoints", "last_refused_at");
    await queryInterface.removeColumn("endpoints", "verification_secret");
    await queryInterface.removeColumn("endpoints", "verification");
  },
};
