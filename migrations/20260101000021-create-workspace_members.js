module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
CREATE TABLE workspace_members (
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id      BIGINT UNSIGNED NOT NULL,
  created_at   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, user_id),
  INDEX idx_workspace_members_user (user_id),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
)
`);
    await queryInterface.sequelize.query(`
ALTER TABLE sessions
  ADD COLUMN workspace_id BIGINT UNSIGNED NULL AFTER user_id,
  ADD CONSTRAINT fk_sessions_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE SET NULL
`);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(
      "ALTER TABLE sessions DROP FOREIGN KEY fk_sessions_workspace, DROP COLUMN workspace_id",
    );
    await queryInterface.dropTable("workspace_members");
  },
};
