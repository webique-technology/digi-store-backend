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
    subcategory: { type: mongoose.Schema.Types.ObjectId, ref: "Category", default: null },
    price: { type: Number, required: true, min: 0 },
    sale_price: { type: Number, default: null },
    stock: { type: Number, default: 0, min: 0 },
    status: { type: Number, default: 1 },
    is_bestseller: { type: Number, default: 0 },
    is_deal: { type: Number, default: 0 },
    description: { type: String, default: "" },
    meta_title: { type: String, default: "" },
    meta_description: { type: String, default: "" },
    features: { type: [String], default: [] },
    // Ordered label/value rows, e.g. { label: "Material", value: "Paper" }
    specifications: {
      type: [
        new mongoose.Schema(
          { label: { type: String, required: true, trim: true }, value: { type: String, required: true, trim: true } },
          { _id: false }
        ),
      ],
      default: [],
    },
    images: [imageSchema],
  },
  { timestamps: true }
);

productSchema.index({ category: 1, status: 1 });
productSchema.index({ subcategory: 1, status: 1 });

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
productSchema.virtual("subcategory_id").get(function () {
  return this.subcategory?._id || this.subcategory || null;
});
productSchema.virtual("subcategory_name").get(function () {
  return this.subcategory?.name || null;
});
productSchema.virtual("subcategory_slug").get(function () {
  return this.subcategory?.slug || null;
});

module.exports = mongoose.model("Product", productSchema);
