const mongoose = require("mongoose");

// Append-only record of every call the server makes to a third-party API (utils/outbound.js).
// URLs and bodies are stored with credentials and personal details already masked.
const externalCallSchema = new mongoose.Schema(
  {
    provider: { type: String, required: true },
    op: { type: String, default: null },
    method: { type: String, required: true },
    url: { type: String, required: true },
    ok: { type: Boolean, default: false },
    status: { type: Number, default: null },
    duration_ms: { type: Number, default: null },
    error: { type: String, default: null },
    request: { type: String, default: null },
    response: { type: String, default: null },
  },
  { timestamps: { createdAt: "created_at", updatedAt: false } }
);

externalCallSchema.index({ provider: 1, created_at: -1 });
externalCallSchema.index({ ok: 1, created_at: -1 });
externalCallSchema.index({ created_at: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60, name: "ttl_90_days" });

externalCallSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace"], function () {
  throw new Error("External call records are append-only");
});

module.exports = mongoose.model("ExternalCall", externalCallSchema);
