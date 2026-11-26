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
  },
  { timestamps: { createdAt: "created_at", updatedAt: "updated_at" } }
);

orderSchema.virtual("items_count").get(function () {
  return (this.items || []).reduce((n, i) => n + i.qty, 0);
});

module.exports = mongoose.model("Order", orderSchema);
