const mongoose = require("mongoose");
const connectDB = require("../src/config/db");
const Blog = require("../src/models/Blog");
const { cleanHtml } = require("../src/utils/html");
const blogs = require("../data/blogs.json");

(async () => {
  await connectDB();
  const existing = new Set((await Blog.find({}, "slug")).map((b) => b.slug));
  const missing = blogs.filter((b) => !existing.has(b.slug)).map((b) => ({ ...b, body: cleanHtml(b.body) }));
  if (missing.length) await Blog.insertMany(missing);
  console.log(`Added ${missing.length} blogs, ${blogs.length - missing.length} already existed`);
  await mongoose.disconnect();
})();
