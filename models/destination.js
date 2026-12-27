const { DataTypes } = require("sequelize");
const sequelize = require("../database");
const { AppError, publicId, randomToken } = require("../utils");
const {
  encryptionKey,
  encryptSecret,
  decryptSecret,
} = require("../utils/secretBox");

const Destination = sequelize.define(
  "Destination",
  {
    publicId: {
      type: DataTypes.CHAR(30),
      allowNull: false,
      unique: true,
      defaultValue: () => publicId("dst"),
    },
    endpointId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
    name: { type: DataTypes.STRING(100), allowNull: false },
    url: { type: DataTypes.STRING(2048), allowNull: false },
    customHeaders: { type: DataTypes.JSON, allowNull: true },
    filter: { type: DataTypes.JSON, allowNull: true },
    forwardPath: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    },
    template: { type: DataTypes.JSON, allowNull: true },
    signingSecret: { type: DataTypes.BLOB, allowNull: false },
    timeoutMs: {
      type: DataTypes.INTEGER.UNSIGNED,
      allowNull: false,
      defaultValue: 10000,
    },
    maxAttempts: {
      type: DataTypes.TINYINT.UNSIGNED,
      allowNull: false,
      defaultValue: 16,
    },
    isActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    failingSince: { type: DataTypes.DATE(3), allowNull: true },
    alertedAt: { type: DataTypes.DATE(3), allowNull: true },
    createdAt: DataTypes.DATE(3),
    deletedAt: DataTypes.DATE(3),
  },
  {
    tableName: "destinations",
    underscored: true,
    updatedAt: false,
    paranoid: true,
  },
);

Destination.assertEncryptionKey = encryptionKey;
Destination.encryptSecret = encryptSecret;

Destination.generateSecret = () => `whsec_${randomToken(32)}`;

Destination.getOwned = async (workspaceId, id) => {
  const destination = await Destination.findOne({
    where: { publicId: id },
    include: [
      {
        model: sequelize.models.Endpoint.forWorkspace(workspaceId),
        as: "endpoint",
        required: true,
      },
    ],
  });
  if (!destination)
    throw new AppError("NOT_FOUND", 404, "Destination not found");
  return destination;
};

Destination.prototype.decryptSecret = function () {
  return decryptSecret(this.signingSecret);
};

Destination.prototype.present = function () {
  return {
    id: this.publicId,
    name: this.name,
    url: this.url,
    customHeaders: this.customHeaders,
    filter: this.filter ?? null,
    forwardPath: this.forwardPath,
    template: this.template ?? null,
    timeoutMs: this.timeoutMs,
    maxAttempts: this.maxAttempts,
    isActive: this.isActive,
    failingSince: this.failingSince ?? null,
    createdAt: this.createdAt,
  };
};

module.exports = Destination;
