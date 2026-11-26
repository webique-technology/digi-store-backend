const mongoose = require("mongoose");
const { variantsOf } = require("../utils/images");

const imageSchema = new mongoose.Schema({
  image_path: { type: String, required: true },
  type: { type: String, enum: ["image", "video"], default: "image" },
  is_primary: { type: Boolean, default: false },
  sort_order: { type: Number, default: 0 },
});

imageSchema.virtual("variants").get(function () {
  return this.type === "video" ? null : variantsOf(this.image_path);
});

const productSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true },
    category: { type: mongoose.Schema.Types.ObjectId, ref: "Category" },
    price: { type: Number, required: true, min: 0 },
    sale_price: { type: Number, default: null },
    stock: { type: Number, default: 0, min: 0 },
    status: { type: Number, default: 1 },
    is_bestseller: { type: Number, default: 0 },
    description: { type: String, default: "" },
    meta_title: { type: String, default: "" },
    meta_description: { type: String, default: "" },
    features: { type: [String], default: [] },
    specifications: { type: Object, default: {} },
    images: [imageSchema],
  },
  { timestamps: true }
);

productSchema.virtual("primary_image").get(function () {
  const images = this.images || [];
  const img = images.find((i) => i.is_primary) || images.find((i) => i.type !== "video");
  return img ? img.image_path : null;
});

productSchema.virtual("primary_image_variants").get(function () {
  return variantsOf(this.primary_image);
});

productSchema.virtual("category_id").get(function () {
  return this.category?._id || this.category || null;
});
productSchema.virtual("category_name").get(function () {
  return this.category?.name || null;
});
productSchema.virtual("category_slug").get(function () {
  return this.category?.slug || null;
});

module.exports = mongoose.model("Product", productSchema);
