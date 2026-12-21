// AES-256-GCM for secrets kept in the database (e.g. the Shiprocket token).
// The key is 32 random bytes from env, base64 or hex: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
const crypto = require("crypto");

const keyFrom = (envName) => {
  const raw = process.env[envName] || "";
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error(`${envName} must be 32 random bytes (base64 or hex)`);
  return key;
};

const seal = (plaintext, envName) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", keyFrom(envName), iv);
  const data = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
};

// Returns null when the box was made with another key or was tampered with
const open = (box, envName) => {
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", keyFrom(envName), Buffer.from(box.iv, "base64"));
    decipher.setAuthTag(Buffer.from(box.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(box.data, "base64")), decipher.final()]).toString("utf8");
  } catch (err) {
    if (/must be 32 random bytes/.test(err.message)) throw err;
    return null;
  }
};

module.exports = { seal, open, keyFrom };
