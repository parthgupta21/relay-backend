const { DataTypes, Op } = require("sequelize");
const sequelize = require("../database");
const { publicId, randomToken, sha256 } = require("../utils");

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const WorkspaceInvite = sequelize.define(
  "WorkspaceInvite",
  {
    publicId: {
      type: DataTypes.CHAR(30),
      allowNull: false,
      unique: true,
      defaultValue: () => publicId("inv"),
    },
    workspaceId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
    email: { type: DataTypes.STRING(255), allowNull: false },
    tokenHash: { type: DataTypes.BLOB, allowNull: false, unique: true },
    expiresAt: { type: DataTypes.DATE(3), allowNull: false },
    createdAt: DataTypes.DATE(3),
  },
  {
    tableName: "workspace_invites",
    underscored: true,
    updatedAt: false,
    scopes: { open: () => ({ where: { expiresAt: { [Op.gt]: new Date() } } }) },
  },
);

WorkspaceInvite.issue = async (workspaceId, email, transaction) => {
  const token = randomToken(32);
  await WorkspaceInvite.destroy({ where: { workspaceId, email }, transaction });
  const invite = await WorkspaceInvite.create(
    {
      workspaceId,
      email,
      tokenHash: sha256(token),
      expiresAt: new Date(Date.now() + INVITE_TTL_MS),
    },
    { transaction },
  );
  return { invite, token };
};

WorkspaceInvite.prototype.present = function () {
  return {
    id: this.publicId,
    email: this.email,
    expiresAt: this.expiresAt,
  };
};

module.exports = WorkspaceInvite;
