const mongoose = require("mongoose");
const connectDB = require("../src/config/db");
const Category = require("../src/models/Category");
const Product = require("../src/models/Product");
const products = require("../data/products.json");

(async () => {
  await connectDB();

  const categoryIds = Object.fromEntries((await Category.find({}, "slug")).map((c) => [c.slug, c._id]));
  const missingCats = [...new Set(products.map((p) => p.category_slug).filter((s) => !categoryIds[s]))];
  if (missingCats.length) {
    console.error(`Missing categories: ${missingCats.join(", ")}. Run npm run seed:categories first.`);
    process.exit(1);
  }

  const existing = new Set((await Product.find({}, "slug")).map((p) => p.slug));
  const missing = products
    .filter((p) => !existing.has(p.slug))
    .map(({ category_slug, ...p }) => ({ ...p, category: categoryIds[category_slug] }));

  if (missing.length) await Product.insertMany(missing);
  console.log(`Added ${missing.length} products, ${products.length - missing.length} already existed`);
  await mongoose.disconnect();
})();
