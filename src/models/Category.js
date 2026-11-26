const mongoose = require("mongoose");
const { variantsOf } = require("../utils/images");

const categorySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true },
    image: { type: String, default: null },
    status: { type: Number, default: 1 },
  },
  { timestamps: true }
);

categorySchema.virtual("image_variants").get(function () {
  return variantsOf(this.image);
});

module.exports = mongoose.model("Category", categorySchema);
