const router = require("express").Router();
const Blog = require("../models/Blog");
const Product = require("../models/Product");
const blogCategories = require("../../data/blog-categories.json");
const { ok, fail, paginate, pageMeta, escapeRegex } = require("../utils/respond");

const LIST_FIELDS = "title slug subtitle excerpt category tag tags cover_image author read_time published_at";

const publishedFilter = () => ({ status: 1, published_at: { $lte: new Date() } });

router.get("/", async (req, res) => {
  const { category, tag, q } = req.query;
  const { page, limit, skip } = paginate(req.query, 50);
  const filter = publishedFilter();
  if (category) filter.category = category;
  if (tag) filter.tags = tag;
  if (q) filter.title = { $regex: escapeRegex(q), $options: "i" };

  const [rows, total] = await Promise.all([
    Blog.find(filter, LIST_FIELDS).sort({ published_at: -1 }).skip(skip).limit(limit),
    Blog.countDocuments(filter),
  ]);
  ok(res, rows, pageMeta(total, page, limit));
});

router.get("/categories", async (req, res) => {
  const counts = await Blog.aggregate([{ $match: publishedFilter() }, { $group: { _id: "$category", n: { $sum: 1 } } }]);
  const countMap = Object.fromEntries(counts.map((c) => [c._id, c.n]));
  ok(res, blogCategories.map((c) => ({ ...c, post_count: countMap[c.slug] || 0 })));
});

router.get("/:slug", async (req, res) => {
  const blog = await Blog.findOne({ slug: req.params.slug, ...publishedFilter() });
  if (!blog) return fail(res, 404, "Blog not found");

  // Related: hand-picked slugs first, then same category, then latest
  const related = blog.related_slugs.length
    ? await Blog.find({ ...publishedFilter(), slug: { $in: blog.related_slugs } }, LIST_FIELDS).limit(3)
    : [];
  for (const extra of [{ category: blog.category }, {}]) {
    if (related.length >= 3) break;
    const exclude = [blog.slug, ...related.map((r) => r.slug)];
    const more = await Blog.find({ ...publishedFilter(), ...extra, slug: { $nin: exclude } }, LIST_FIELDS)
      .sort({ published_at: -1 })
      .limit(3 - related.length);
    related.push(...more);
  }

  const data = blog.toJSON();
  const productSlug = blog.featured_product?.product_slug;
  data.featured_product.product = productSlug
    ? await Product.findOne({ slug: productSlug, status: 1 }, "title slug price sale_price stock images")
    : null;
  data.related = related;
  ok(res, data);
});

module.exports = router;
