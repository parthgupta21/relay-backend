module.exports = {
  up: (queryInterface) =>
    queryInterface.sequelize.query(`
CREATE TABLE workspace_invites (
  id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  public_id    CHAR(30) NOT NULL UNIQUE,
  workspace_id BIGINT UNSIGNED NOT NULL,
  email        VARCHAR(255) NOT NULL,
  token_hash   BINARY(32) NOT NULL UNIQUE,
  expires_at   DATETIME(3) NOT NULL,
  created_at   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_workspace_invites_email (workspace_id, email),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
)
`),
  down: (queryInterface) => queryInterface.dropTable("workspace_invites"),
};
