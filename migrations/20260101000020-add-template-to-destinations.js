module.exports = {
  up: (queryInterface) =>
    queryInterface.sequelize.query(`
ALTER TABLE destinations
  ADD COLUMN template JSON NULL AFTER forward_path
`),
  down: (queryInterface) =>
    queryInterface.removeColumn("destinations", "template"),
};
