const mongoose = require("mongoose");
const { variantsOf } = require("../utils/images");

const itemSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: "Product" },
    title: String,
    image_path: String,
    price: Number,
    unit_price: Number,
    qty: Number,
    line_total: Number,
  },
  { _id: false }
);

itemSchema.virtual("image_variants").get(function () {
  return variantsOf(this.image_path);
});

const attemptSchema = new mongoose.Schema(
  {
    merchant_order_id: { type: String, required: true },
    phonepe_order_id: { type: String, default: null },
    redirect_url: { type: String, default: null },
    expire_at: { type: Date, default: null },
    // CREATING until PhonePe answers; then PENDING | COMPLETED | FAILED, or NOT_CREATED if PhonePe never got it
    state: { type: String, default: "CREATING" },
    created_at: { type: Date, default: Date.now },
  },
  { _id: false }
);

// "kind" rather than "type": mongoose reads a "type" key as the schema type
const trackEventSchema = new mongoose.Schema(
  { kind: String, date: String, time: String, description: String, location: String, receiver: String, image_id: String },
  { _id: false }
);

// Browser details Meta uses to match the Purchase event to an ad click
const metaClientSchema = new mongoose.Schema({ ip: String, user_agent: String, fbp: String, fbc: String }, { _id: false });

const orderSchema = new mongoose.Schema(
  {
    order_number: { type: String, required: true, unique: true },
    customer: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", default: null },
    customer_name: { type: String, required: true },
    phone: { type: String, required: true },
    email: { type: String, default: "" },
    address: { type: String, required: true },
    city: { type: String, required: true },
    state: { type: String, required: true },
    pincode: { type: String, required: true },
    notes: { type: String, default: "" },
    items: [itemSchema],
    subtotal: Number,
    discount: { type: Number, default: 0 },
    coupon_code: { type: String, default: null },
    shipping: Number,
    total: Number,
    status: {
      type: String,
      enum: ["new", "confirmed", "shipped", "delivered", "cancelled"],
      default: "new",
    },
    payment_method: { type: String, enum: ["cod", "phonepe"], default: "cod" },
    // unpaid: COD. review: PhonePe reported a payment that does not match the order and needs a human
    payment_status: { type: String, enum: ["unpaid", "pending", "paid", "failed", "expired", "review"], default: "unpaid" },
    payment: {
      attempts: { type: [attemptSchema], default: undefined },
      transaction_id: String,
      merchant_order_id: String,
      mode: String,
      amount_paise: Number,
      paid_at: Date,
      error_code: String,
      last_synced_at: Date,
      next_sync_at: Date,
    },
    shipment: {
      // "shiprocket" for shipments booked through Shiprocket; empty for AWBs entered by hand (Shree Tirupati)
      provider: String,
      courier: String,
      courier_id: Number,
      awb: String,
      // Shiprocket ids: kept even if AWB assignment fails, so a retry reuses the same Shiprocket order
      sr_order_id: Number,
      sr_shipment_id: Number,
      sr_reference: String,
      package: { weight: Number, length: Number, breadth: Number, height: Number },
      etd: String,
      pickup_scheduled_at: String,
      pickup_requested_at: Date,
      shipped_at: Date,
      delivered_at: Date,
      // Last courier answer, refreshed by services/shipping.js
      tracking: {
        found: Boolean,
        message: String,
        status: String,
        from: String,
        to: String,
        consignee: String,
        booked_on: String,
        etd: String,
        delivered: Boolean,
        returned: Boolean,
        events: { type: [trackEventSchema], default: undefined },
        last_location: { branch: String, address: String, contact: String },
        checked_at: Date,
      },
    },
    // Latest payment or refund change and what caused it (webhook, polling, status_page, checkout, admin)
    payment_last_update: {
      source: String,
      event: String,
      state: String,
      at: Date,
      event_id: { type: mongoose.Schema.Types.ObjectId, ref: "PaymentEvent" },
    },
    // Full refund of a cancelled PhonePe order. INITIATING: sent (or about to be) but PhonePe has not answered yet
    refund: {
      merchant_refund_id: String,
      refund_id: String,
      amount_paise: Number,
      state: { type: String, enum: ["INITIATING", "PENDING", "COMPLETED", "FAILED"] },
      error_code: String,
      attempts: Number,
      requested_by: String,
      requested_at: Date,
      completed_at: Date,
      last_synced_at: Date,
    },
    idempotency_key: { type: String, select: false },
    request_hash: { type: String, select: false },
    access_nonce: { type: String, select: false },
    meta_client: { type: metaClientSchema, select: false },
  },
  { timestamps: { createdAt: "created_at", updatedAt: "updated_at" } }
);

orderSchema.index({ idempotency_key: 1 }, { unique: true, partialFilterExpression: { idempotency_key: { $type: "string" } } });
orderSchema.index({ "payment.attempts.merchant_order_id": 1 }, { sparse: true });
orderSchema.index({ payment_status: 1, "payment.next_sync_at": 1 });
orderSchema.index({ "refund.state": 1 }, { sparse: true });
orderSchema.index({ status: 1, "shipment.tracking.checked_at": 1 }, { partialFilterExpression: { "shipment.awb": { $type: "string" } } });

orderSchema.virtual("items_count").get(function () {
  return (this.items || []).reduce((n, i) => n + i.qty, 0);
});

module.exports = mongoose.model("Order", orderSchema);
