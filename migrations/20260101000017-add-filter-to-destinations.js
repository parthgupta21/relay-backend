module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
ALTER TABLE destinations
  ADD COLUMN filter JSON NULL AFTER custom_headers
`);
    await queryInterface.sequelize.query(`
ALTER TABLE deliveries
  MODIFY COLUMN status ENUM('pending','in_flight','retry_scheduled','succeeded','failed','filtered') NOT NULL
`);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(
      "DELETE FROM deliveries WHERE status = 'filtered'",
    );
    await queryInterface.sequelize.query(`
ALTER TABLE deliveries
  MODIFY COLUMN status ENUM('pending','in_flight','retry_scheduled','succeeded','failed') NOT NULL
`);
    await queryInterface.removeColumn("destinations", "filter");
  },
};
