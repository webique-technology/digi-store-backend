const mongoose = require("mongoose");

const changeSchema = new mongoose.Schema({ field: String, from: mongoose.Schema.Types.Mixed, to: mongoose.Schema.Types.Mixed }, { _id: false });

// Append-only record of what admins did: every change made through the admin API, plus sign-ins
const adminEventSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["change", "auth"], required: true },
    group: { type: String, enum: ["orders", "catalog", "content", "settings", "signins"], required: true },
    section: { type: String, default: null },
    action: { type: String, required: true },
    admin: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
    admin_name: { type: String, default: null },
    target_type: { type: String, default: null },
    target_id: { type: String, default: null },
    target_label: { type: String, default: null },
    changes: { type: [changeSchema], default: undefined },
    success: { type: Boolean, default: true },
    note: { type: String, default: null },
    method: { type: String, default: null },
    path: { type: String, default: null },
    ip: { type: String, default: null },
    user_agent: { type: String, default: null },
  },
  { timestamps: { createdAt: "created_at", updatedAt: false } }
);

adminEventSchema.index({ created_at: -1 });
adminEventSchema.index({ group: 1, created_at: -1 });
adminEventSchema.index({ admin: 1, created_at: -1 });
adminEventSchema.index({ target_id: 1, created_at: 1 });

adminEventSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace"], function () {
  throw new Error("Admin events are append-only");
});

module.exports = mongoose.model("AdminEvent", adminEventSchema);
