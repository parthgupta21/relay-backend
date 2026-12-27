module.exports = {
  up: (queryInterface) =>
    queryInterface.sequelize.query(`
ALTER TABLE destinations
  ADD COLUMN forward_path BOOLEAN NOT NULL DEFAULT FALSE AFTER filter
`),
  down: (queryInterface) =>
    queryInterface.removeColumn("destinations", "forward_path"),
};
