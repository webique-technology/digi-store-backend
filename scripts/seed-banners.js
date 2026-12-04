const mongoose = require("mongoose");
const connectDB = require("../src/config/db");
const Banner = require("../src/models/Banner");
const banners = require("../data/banners.json");

(async () => {
  await connectDB();
  const existing = new Set((await Banner.find({}, "image_desktop")).map((b) => b.image_desktop));
  const missing = banners.filter((b) => !existing.has(b.image_desktop));
  if (missing.length) await Banner.insertMany(missing.map((b) => ({ placement: "hero", ...b })));
  console.log(`Added ${missing.length} banners, ${banners.length - missing.length} already existed`);
  await mongoose.disconnect();
})();
