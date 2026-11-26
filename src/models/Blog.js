const mongoose = require("mongoose");
const { variantsOf } = require("../utils/images");

const textItem = { _id: false };

const blogSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true },
    subtitle: { type: String, default: "" },
    excerpt: { type: String, default: "" },
    category: { type: String, default: "" },
    tag: { type: String, default: "" },
    tags: { type: [String], default: [] },
    cover_image: { type: String, default: null },
    hero_image: { type: String, default: null },
    hero_image_tag: { type: String, default: "" },
    hero_image_credit: { type: String, default: "" },
    author: {
      name: { type: String, default: "" },
      initials: { type: String, default: "" },
      role: { type: String, default: "" },
      avatar: { type: String, default: null },
      bio: { type: String, default: "" },
    },
    // Rich text (sanitized HTML)
    body: { type: String, default: "" },
    pull_quote: {
      text: { type: String, default: "" },
      author: { type: String, default: "" },
    },
    metrics: [new mongoose.Schema({ value: String, title: String, desc: String }, textItem)],
    steps: [new mongoose.Schema({ number: String, title: String, desc: String }, textItem)],
    embellishments: [new mongoose.Schema({ title: String, icon: String, desc: String }, textItem)],
    featured_product: {
      product_slug: { type: String, default: null },
      title: { type: String, default: "" },
      tag: { type: String, default: "" },
      eco_label: { type: String, default: "" },
      desc: { type: String, default: "" },
      price: { type: Number, default: null },
      original_price: { type: Number, default: null },
      image: { type: String, default: null },
    },
    related_slugs: { type: [String], default: [] },
    read_time: { type: Number, default: 0 },
    published_at: { type: Date, default: Date.now },
    status: { type: Number, default: 1 },
    meta_title: { type: String, default: "" },
    meta_description: { type: String, default: "" },
  },
  { timestamps: true }
);

blogSchema.index({ status: 1, published_at: -1 });

blogSchema.virtual("cover_image_variants").get(function () {
  return variantsOf(this.cover_image);
});
blogSchema.virtual("hero_image_variants").get(function () {
  return variantsOf(this.hero_image);
});

module.exports = mongoose.model("Blog", blogSchema);
