module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
ALTER TABLE endpoints MODIFY slug CHAR(24) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL
`);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
ALTER TABLE endpoints MODIFY slug CHAR(24) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL
`);
  },
};
