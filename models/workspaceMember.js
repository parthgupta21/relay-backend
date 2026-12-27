const { DataTypes } = require("sequelize");
const sequelize = require("../database");

const WorkspaceMember = sequelize.define(
  "WorkspaceMember",
  {
    workspaceId: {
      type: DataTypes.BIGINT.UNSIGNED,
      allowNull: false,
      primaryKey: true,
    },
    userId: {
      type: DataTypes.BIGINT.UNSIGNED,
      allowNull: false,
      primaryKey: true,
    },
    createdAt: DataTypes.DATE(3),
  },
  {
    tableName: "workspace_members",
    underscored: true,
    updatedAt: false,
  },
);

WorkspaceMember.findActive = (workspaceId, userId) =>
  WorkspaceMember.findOne({
    where: { workspaceId, userId },
    include: [
      {
        association: "workspace",
        where: { status: "active" },
        required: true,
      },
    ],
  });

module.exports = WorkspaceMember;
