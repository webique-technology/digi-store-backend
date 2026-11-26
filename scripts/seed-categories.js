const mongoose = require("mongoose");
const connectDB = require("../src/config/db");
const Category = require("../src/models/Category");
const categories = require("../data/categories.json");

(async () => {
  await connectDB();
  const existing = new Set((await Category.find({}, "slug")).map((c) => c.slug));
  const missing = categories.filter((c) => !existing.has(c.slug));
  if (missing.length) await Category.insertMany(missing);
  console.log(`Added ${missing.length} categories, ${categories.length - missing.length} already existed`);
  await mongoose.disconnect();
})();
