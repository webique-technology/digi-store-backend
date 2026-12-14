const mongoose = require("mongoose");
const { variantsOf } = require("../utils/images");

const PLACEMENTS = ["hero", "promo", "bestseller_side"];
const LINK_TYPES = ["url", "category", "product"];
const SLOT_LIMITS = { promo: 3, bestseller_side: 2 };

const bannerSchema = new mongoose.Schema(
  {
    placement: { type: String, enum: PLACEMENTS, default: "hero", index: true },
    title: { type: String, default: "" },
    subtitle: { type: String, default: "" },
    cta_label: { type: String, default: "" },
    alt_text: { type: String, default: "" },
    show_text: { type: Boolean, default: true },
    link_type: { type: String, enum: LINK_TYPES, default: "url" },
    link_ref: { type: String, default: "" },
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

// Banners saved before placements existed have no placement field and count as hero
bannerSchema.statics.inPlacement = (placement) =>
  placement === "hero" ? { placement: { $in: ["hero", null] } } : { placement };

const Banner = mongoose.model("Banner", bannerSchema);
Banner.PLACEMENTS = PLACEMENTS;
Banner.LINK_TYPES = LINK_TYPES;
Banner.SLOT_LIMITS = SLOT_LIMITS;

module.exports = Banner;
