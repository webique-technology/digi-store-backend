const router = require("express").Router();
const auth = require("../middleware/auth");
const { upload, removeFile } = require("../middleware/upload");
const Blog = require("../models/Blog");
const { cleanHtml, readTimeMinutes } = require("../utils/html");
const { ok, fail, paginate, pageMeta, slugify, escapeRegex } = require("../utils/respond");

router.use(auth);

// Accepts JSON, or multipart with object/array fields sent as JSON strings
const blogUpload = upload("blogs").fields([
  { name: "cover_image", maxCount: 1 },
  { name: "hero_image", maxCount: 1 },
]);

const JSON_FIELDS = ["author", "pull_quote", "metrics", "steps", "embellishments", "featured_product", "tags", "related_slugs"];
const TEXT_FIELDS = ["subtitle", "excerpt", "category", "tag", "hero_image_tag", "hero_image_credit", "meta_title", "meta_description"];

const uploaded = (req, name) => req.files?.[name]?.[0]?.relPath;
const dropUploads = (req) => Object.values(req.files || {}).flat().forEach((f) => removeFile(f.relPath));

// Seeded posts share one file between cover, hero and avatar, so only delete files no blog still references
const removeUnused = async (paths) => {
  for (const p of new Set(paths.filter(Boolean))) {
    const inUse = await Blog.exists({
      $or: [{ cover_image: p }, { hero_image: p }, { "author.avatar": p }, { "featured_product.image": p }],
    });
    if (!inUse) removeFile(p);
  }
};

const uniqueSlug = async (text, exceptId) => {
  const base = slugify(text) || "blog";
  let slug = base;
  for (let i = 2; await Blog.exists({ slug, _id: { $ne: exceptId } }); i++) slug = `${base}-${i}`;
  return slug;
};

// Returns { fields } or { errors }; only keys present in the request are included (partial updates)
const readFields = (body, isCreate) => {
  const fields = {};
  const errors = {};

  if (isCreate || body.title !== undefined) {
    fields.title = String(body.title || "").trim();
    if (!fields.title) errors.title = "Required";
  }
  for (const key of TEXT_FIELDS) if (body[key] !== undefined) fields[key] = String(body[key]);
  for (const key of JSON_FIELDS) {
    if (body[key] === undefined) continue;
    try {
      fields[key] = typeof body[key] === "string" ? JSON.parse(body[key]) : body[key];
    } catch {
      errors[key] = "Invalid JSON";
    }
  }
  if (body.body !== undefined) fields.body = cleanHtml(body.body);
  if (body.read_time !== undefined && body.read_time !== "") fields.read_time = Number(body.read_time);
  else if (fields.body !== undefined) fields.read_time = readTimeMinutes(fields.body);
  if (body.status !== undefined) fields.status = Number(body.status);
  if (body.published_at) {
    const date = new Date(body.published_at);
    if (isNaN(date)) errors.published_at = "Invalid date";
    else fields.published_at = date;
  }
  for (const key of ["cover_image", "hero_image"]) {
    if (typeof body[key] === "string") fields[key] = body[key] || null;
  }
  return Object.keys(errors).length ? { errors } : { fields };
};

router.get("/", async (req, res) => {
  const { q, status, category } = req.query;
  const { page, limit, skip } = paginate(req.query, 100);
  const filter = {};
  if (q) filter.title = { $regex: escapeRegex(q), $options: "i" };
  if (status !== undefined && status !== "") filter.status = Number(status);
  if (category) filter.category = category;

  const [rows, total] = await Promise.all([
    Blog.find(filter, "title slug category tag cover_image author.name read_time published_at status updatedAt")
      .sort({ published_at: -1 })
      .skip(skip)
      .limit(limit),
    Blog.countDocuments(filter),
  ]);
  ok(res, rows, pageMeta(total, page, limit));
});

router.get("/:id", async (req, res) => {
  const blog = await Blog.findById(req.params.id);
  if (!blog) return fail(res, 404, "Blog not found");
  ok(res, blog);
});

router.post("/", blogUpload, async (req, res) => {
  const { fields, errors } = readFields(req.body, true);
  if (errors) {
    dropUploads(req);
    return fail(res, 422, "Please check the form", errors);
  }
  fields.slug = await uniqueSlug(req.body.slug || fields.title);
  if (uploaded(req, "cover_image")) fields.cover_image = uploaded(req, "cover_image");
  if (uploaded(req, "hero_image")) fields.hero_image = uploaded(req, "hero_image");

  try {
    ok(res, await Blog.create(fields), {}, "Blog created");
  } catch (err) {
    dropUploads(req);
    throw err;
  }
});

const update = async (req, res) => {
  const blog = await Blog.findById(req.params.id);
  const { fields, errors } = readFields(req.body, false);
  if (!blog || errors) {
    dropUploads(req);
    return blog ? fail(res, 422, "Please check the form", errors) : fail(res, 404, "Blog not found");
  }

  if (req.body.slug || (fields.title && fields.title !== blog.title && !req.body.keep_slug)) {
    fields.slug = await uniqueSlug(req.body.slug || fields.title, blog._id);
  }
  const old = [];
  for (const key of ["cover_image", "hero_image"]) {
    const file = uploaded(req, key);
    if (file) fields[key] = file;
    if (key in fields && fields[key] !== blog[key]) old.push(blog[key]);
  }

  blog.set(fields);
  try {
    await blog.save();
  } catch (err) {
    dropUploads(req);
    throw err;
  }
  await removeUnused(old);
  ok(res, blog, {}, "Blog updated");
};

router.put("/:id", blogUpload, update);
router.post("/:id", blogUpload, update);

router.patch("/:id", async (req, res) => {
  const blog = await Blog.findByIdAndUpdate(req.params.id, { status: Number(req.body.status) }, { returnDocument: "after" });
  if (!blog) return fail(res, 404, "Blog not found");
  ok(res, blog);
});

router.delete("/:id", async (req, res) => {
  const blog = await Blog.findByIdAndDelete(req.params.id);
  if (!blog) return fail(res, 404, "Blog not found");
  await removeUnused([blog.cover_image, blog.hero_image, blog.author?.avatar, blog.featured_product?.image]);
  ok(res, null, {}, "Blog deleted");
});

module.exports = router;
