module.exports = {
  up: (queryInterface) =>
    queryInterface.sequelize.query(`
ALTER TABLE destinations
  ADD COLUMN failing_since DATETIME(3) NULL AFTER is_active,
  ADD COLUMN alerted_at DATETIME(3) NULL AFTER failing_since
`),
  down: async (queryInterface) => {
    await queryInterface.removeColumn("destinations", "alerted_at");
    await queryInterface.removeColumn("destinations", "failing_since");
  },
};
