const mongoose = require("mongoose");

// Append-only audit trail of everything that touches money: webhooks PhonePe sends us and every
// payment or refund change we make, with what triggered it.
const paymentEventSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["webhook", "internal"], required: true },
    // What caused it: a PhonePe webhook, the background poller, the customer's status page, checkout, or an admin
    source: { type: String, enum: ["webhook", "polling", "status_page", "checkout", "admin", "system"], required: true },
    event: { type: String, required: true },
    order: { type: mongoose.Schema.Types.ObjectId, ref: "Order", default: null },
    order_number: { type: String, default: null },
    customer: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", default: null },
    actor: { type: String, default: null },
    state: { type: String, default: null },
    previous_state: { type: String, default: null },
    amount_paise: { type: Number, default: null },
    merchant_order_id: { type: String, default: null },
    phonepe_order_id: { type: String, default: null },
    transaction_id: { type: String, default: null },
    merchant_refund_id: { type: String, default: null },
    refund_id: { type: String, default: null },
    error_code: { type: String, default: null },
    note: { type: String, default: null },
    // Webhook only
    phonepe_event: { type: String, default: null },
    verified: { type: Boolean, default: null },
    auth_variant: { type: String, default: null },
    ip: { type: String, default: null },
    payload: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: { createdAt: "created_at", updatedAt: false } }
);

paymentEventSchema.index({ order: 1, created_at: 1 });
paymentEventSchema.index({ customer: 1, created_at: -1 });
paymentEventSchema.index({ merchant_order_id: 1 });
paymentEventSchema.index({ kind: 1, created_at: -1 });

const appendOnly = function () {
  throw new Error("Payment events are append-only");
};
paymentEventSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace"], appendOnly);

module.exports = mongoose.model("PaymentEvent", paymentEventSchema);
