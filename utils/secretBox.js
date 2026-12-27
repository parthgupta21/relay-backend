const crypto = require("crypto");

const IV_BYTES = 12;
const TAG_BYTES = 16;

const encryptionKey = () => {
  const bytes = Buffer.from(process.env.RELAY_ENCRYPTION_KEY || "", "base64");
  if (bytes.length !== 32)
    throw new Error("RELAY_ENCRYPTION_KEY must be 32 bytes, base64 encoded");
  return bytes;
};

const encryptSecret = (secret) => {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([
    cipher.update(secret, "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
};

const decryptSecret = (stored) => {
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    encryptionKey(),
    stored.subarray(0, IV_BYTES),
  );
  decipher.setAuthTag(stored.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([
    decipher.update(stored.subarray(IV_BYTES + TAG_BYTES)),
    decipher.final(),
  ]).toString("utf8");
};

module.exports = { encryptionKey, encryptSecret, decryptSecret };
