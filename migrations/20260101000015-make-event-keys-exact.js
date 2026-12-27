module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
ALTER TABLE events MODIFY idempotency_key VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL
`);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
ALTER TABLE events MODIFY idempotency_key VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NULL
`);
  },
};
