const mongoose = require("mongoose");
const { variantsOf } = require("../utils/images");

const bannerSchema = new mongoose.Schema(
  {
    title: { type: String, default: "" },
    subtitle: { type: String, default: "" },
    link_url: { type: String, default: "" },
    image_desktop: { type: String, required: true },
    image_mobile: { type: String, default: null },
    sort_order: { type: Number, default: 0 },
    status: { type: Number, default: 1 },
    start_date: { type: Date, default: null },
    end_date: { type: Date, default: null },
  },
  { timestamps: true }
);

bannerSchema.virtual("image_desktop_variants").get(function () {
  return variantsOf(this.image_desktop);
});
bannerSchema.virtual("image_mobile_variants").get(function () {
  return variantsOf(this.image_mobile);
});

module.exports = mongoose.model("Banner", bannerSchema);
