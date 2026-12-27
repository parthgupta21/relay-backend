const { DataTypes } = require("sequelize");
const sequelize = require("../database");
const { publicId } = require("../utils");

const DEFAULT_PLAN = {
  maxEndpoints: 5,
  maxDestinations: 3,
  maxEventsPerDay: 5000,
  maxEventsPerMonth: 100000,
  maxBodyBytes: 524288,
  retentionDays: 3,
};

const Workspace = sequelize.define(
  "Workspace",
  {
    publicId: {
      type: DataTypes.CHAR(30),
      allowNull: false,
      unique: true,
      defaultValue: () => publicId("ws"),
    },
    ownerUserId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
    status: {
      type: DataTypes.ENUM("active", "suspended", "deleted"),
      allowNull: false,
      defaultValue: "active",
    },
    maxEndpoints: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false },
    maxDestinations: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false },
    maxEventsPerDay: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
    maxEventsPerMonth: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
    maxBodyBytes: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
    retentionDays: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false },
    createdAt: DataTypes.DATE(3),
  },
  {
    tableName: "workspaces",
    underscored: true,
    updatedAt: false,
  },
);

Workspace.planDefaults = () => ({
  ...DEFAULT_PLAN,
  ...JSON.parse(process.env.PLAN_DEFAULTS || "{}"),
});

Workspace.prototype.limits = function () {
  return Object.fromEntries(
    Object.keys(DEFAULT_PLAN).map((key) => [key, this[key]]),
  );
};

module.exports = Workspace;
