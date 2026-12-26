module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
ALTER TABLE destinations ALTER COLUMN max_attempts SET DEFAULT 16
`);
    await queryInterface.sequelize.query(`
UPDATE destinations SET max_attempts = 16 WHERE max_attempts = 8
`);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
ALTER TABLE destinations ALTER COLUMN max_attempts SET DEFAULT 8
`);
    await queryInterface.sequelize.query(`
UPDATE destinations SET max_attempts = 8 WHERE max_attempts = 16
`);
  },
};
