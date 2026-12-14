const mongoose = require("mongoose");
const { variantsOf } = require("../utils/images");

const categorySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true },
    parent: { type: mongoose.Schema.Types.ObjectId, ref: "Category", default: null },
    sort_order: { type: Number, default: 0 },
    image: { type: String, default: null },
    status: { type: Number, default: 1 },
    show_in_menu: { type: Boolean, default: true },
    description: { type: String, default: "" },
    meta_title: { type: String, default: "" },
    meta_description: { type: String, default: "" },
  },
  { timestamps: true }
);

categorySchema.index({ parent: 1, sort_order: 1 });

categorySchema.virtual("image_variants").get(function () {
  return variantsOf(this.image);
});

categorySchema.virtual("parent_id").get(function () {
  return this.parent?._id || this.parent || null;
});

module.exports = mongoose.model("Category", categorySchema);
