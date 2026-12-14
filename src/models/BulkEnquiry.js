const mongoose = require("mongoose");

const STATUSES = ["new", "contacted", "quoted", "won", "lost"];

const bulkEnquirySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 100 },
    business_name: { type: String, default: "", trim: true, maxlength: 150 },
    phone: { type: String, required: true },
    email: { type: String, default: "" },
    city: { type: String, required: true, trim: true },
    state: { type: String, required: true, trim: true },
    quantity: { type: Number, required: true, min: 1 },
    message: { type: String, default: "", maxlength: 2000 },
    product: { type: mongoose.Schema.Types.ObjectId, ref: "Product", default: null },
    product_title: { type: String, default: "" },
    status: { type: String, enum: STATUSES, default: "new" },
    admin_notes: { type: String, default: "", maxlength: 5000 },
  },
  { timestamps: { createdAt: "created_at", updatedAt: "updated_at" } }
);

bulkEnquirySchema.index({ status: 1, created_at: -1 });

module.exports = mongoose.model("BulkEnquiry", bulkEnquirySchema);
module.exports.STATUSES = STATUSES;
