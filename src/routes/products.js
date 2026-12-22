const router = require("express").Router();
const auth = require("../middleware/auth");
const { upload, removeFile } = require("../middleware/upload");
const Product = require("../models/Product");
const { ok, fail, paginate, pageMeta, slugify, escapeRegex } = require("../utils/respond");
const { isId, resolveProductCategories } = require("../utils/categories");
const { cleanHtml } = require("../utils/html");

router.use(auth);

const imagesUpload = upload("products").array("images[]", 10);

const parseJSON = (v, fallback) => {
  try {
    return v ? JSON.parse(v) : fallback;
  } catch {
    return fallback;
  }
};

const num = (v, fallback = 0) => (v === undefined || v === "" || v === null ? fallback : Number(v));

const uniqueSlug = async (title, exceptId) => {
  const base = slugify(title) || "product";
  let slug = base;
  for (let i = 2; await Product.exists({ slug, _id: { $ne: exceptId } }); i++) slug = `${base}-${i}`;
  return slug;
};

const MAX_FEATURES = 20;
const MAX_SPECS = 30;

// Returns { features } or { error }
const readFeatures = (raw) => {
  const list = parseJSON(raw, null);
  if (!Array.isArray(list)) return { error: "Invalid features" };
  const features = list.map((f) => String(f ?? "").trim()).filter(Boolean);
  if (features.length > MAX_FEATURES) return { error: `Up to ${MAX_FEATURES} features` };
  if (features.some((f) => f.length > 300)) return { error: "Each feature must be under 300 characters" };
  return { features };
};

// Returns { specifications } or { error }
const readSpecifications = (raw) => {
  const list = parseJSON(raw, null);
  if (!Array.isArray(list)) return { error: "Invalid specifications" };
  const rows = list
    .map((r) => ({ label: String(r?.label ?? "").trim(), value: String(r?.value ?? "").trim() }))
    .filter((r) => r.label || r.value);
  if (rows.some((r) => !r.label || !r.value)) return { error: "Fill in both the name and value for each specification" };
  if (rows.length > MAX_SPECS) return { error: `Up to ${MAX_SPECS} specifications` };
  if (rows.some((r) => r.label.length > 60 || r.value.length > 300)) return { error: "Specification name or value is too long" };
  return { specifications: rows };
};

const readFields = (body) => {
  const errors = {};
  if (!String(body.title || "").trim()) errors.title = "Required";
  if (!(num(body.price, NaN) >= 0)) errors.price = "Enter a valid price";
  const sale = num(body.sale_price, null);
  if (sale !== null && sale >= num(body.price)) errors.sale_price = "Sale price must be lower than price";

  // Only touch features/specifications when the form sends them
  const extras = {};
  if (body.features !== undefined) {
    const r = readFeatures(body.features);
    r.error ? (errors.features = r.error) : (extras.features = r.features);
  }
  if (body.specifications !== undefined) {
    const r = readSpecifications(body.specifications);
    r.error ? (errors.specifications = r.error) : (extras.specifications = r.specifications);
  }

  return {
    errors,
    fields: {
      title: String(body.title || "").trim(),
      price: num(body.price),
      sale_price: sale,
      stock: num(body.stock),
      status: num(body.status, 1),
      is_bestseller: num(body.is_bestseller),
      is_deal: num(body.is_deal),
      description: cleanHtml(body.description || ""),
      meta_title: body.meta_title || "",
      meta_description: body.meta_description || "",
      ...extras,
    },
  };
};

const VIDEO_LINK = /(youtube\.com|youtu\.be)\/|\.(mp4|webm|ogg|mov)(\?.*)?$/i;

// Image or video URLs added by link instead of upload; invalid entries are reported, not dropped silently
const readMediaLinks = (body) => {
  const links = [];
  const bad = [];
  parseJSON(body.media_links, []).forEach((l) => {
    const raw = String(l?.url || "").trim();
    let url;
    try {
      url = new URL(raw);
    } catch {
      return bad.push(raw);
    }
    if (!/^https?:$/.test(url.protocol) || raw.length > 1000) return bad.push(raw);
    links.push({ image_path: url.href, type: l?.type === "video" || VIDEO_LINK.test(url.href) ? "video" : "image" });
  });
  return { links, bad };
};

// Tokens: "e<existingImageId>" for kept images, "n<index>" for files in images[], "l<index>" for media_links
const buildImages = (existing, files, body, links = []) => {
  const deleted = parseJSON(body.delete_images, []).map(String);
  const kept = existing.filter((img) => !deleted.includes(String(img._id)));
  const byToken = {};
  kept.forEach((img) => (byToken[`e${img._id}`] = { _id: img._id, image_path: img.image_path, type: img.type }));
  files.forEach((f, i) => (byToken[`n${i}`] = { image_path: f.relPath }));
  links.forEach((l, i) => (byToken[`l${i}`] = l));

  const order = parseJSON(body.image_order, []).filter((t) => byToken[t]);
  Object.keys(byToken).forEach((t) => !order.includes(t) && order.push(t));

  const primary = byToken[body.primary_image] ? body.primary_image : order[0];
  const images = order.map((t, i) => ({ ...byToken[t], sort_order: i, is_primary: t === primary }));
  const removed = existing.filter((img) => deleted.includes(String(img._id))).map((img) => img.image_path);
  return { images, removed };
};

// Adds category/subcategory to the fields, or merges their errors
const withCategories = async (body, errors, fields) => {
  const r = await resolveProductCategories(body.category_id, body.subcategory_id);
  Object.assign(errors, r.errors);
  if (r.category) {
    fields.category = r.category._id;
    fields.subcategory = r.subcategory?._id || null;
  }
};

const CATEGORY_FIELDS = [
  { path: "category", select: "name slug" },
  { path: "subcategory", select: "name slug" },
];

router.get("/", async (req, res) => {
  const { q, status, category, subcategory, stock } = req.query;
  const { page, limit, skip } = paginate(req.query, 100);
  const filter = {};
  if (q) {
    const rx = { $regex: escapeRegex(q), $options: "i" };
    filter.$or = [{ title: rx }, { slug: rx }];
  }
  if (status !== undefined && status !== "") filter.status = Number(status);
  if (isId(category)) filter.category = category;
  if (subcategory === "none") filter.subcategory = null;
  else if (isId(subcategory)) filter.subcategory = subcategory;
  if (stock === "low") filter.stock = { $lte: 3 };
  const sort = stock === "low" ? { stock: 1, createdAt: -1 } : { createdAt: -1 };

  const [rows, total] = await Promise.all([
    Product.find(filter).sort(sort).skip(skip).limit(limit).populate(CATEGORY_FIELDS),
    Product.countDocuments(filter),
  ]);
  ok(res, rows, pageMeta(total, page, limit));
});

router.get("/:id", async (req, res) => {
  const product = await Product.findById(req.params.id).populate(CATEGORY_FIELDS);
  if (!product) return fail(res, 404, "Product not found");
  ok(res, product);
});

router.post("/", imagesUpload, async (req, res) => {
  const files = req.files || [];
  const { errors, fields } = readFields(req.body);
  await withCategories(req.body, errors, fields);
  const { links, bad } = readMediaLinks(req.body);
  if (bad.length) errors.images = "Media links must start with http:// or https://";
  if (files.length + links.length > 10) errors.images = "Max 10 images";
  if (Object.keys(errors).length) {
    files.forEach((f) => removeFile(f.relPath));
    return fail(res, 422, "Please check the form", errors);
  }

  const { images } = buildImages([], files, req.body, links);
  const product = await Product.create({ ...fields, images, slug: await uniqueSlug(fields.title) });
  ok(res, product, {}, "Product created");
});

router.post("/:id", imagesUpload, async (req, res) => {
  const files = req.files || [];
  const product = await Product.findById(req.params.id);
  const { errors, fields } = readFields(req.body);
  if (product) await withCategories(req.body, errors, fields);
  const { links, bad } = readMediaLinks(req.body);
  if (bad.length) errors.images = "Media links must start with http:// or https://";
  if (!product || Object.keys(errors).length) {
    files.forEach((f) => removeFile(f.relPath));
    return product ? fail(res, 422, "Please check the form", errors) : fail(res, 404, "Product not found");
  }

  const { images, removed } = buildImages(product.images, files, req.body, links);
  if (images.length > 10) {
    files.forEach((f) => removeFile(f.relPath));
    return fail(res, 422, "Max 10 images", { images: "Max 10 images" });
  }

  if (fields.title !== product.title) fields.slug = await uniqueSlug(fields.title, product._id);
  product.set({ ...fields, images });
  await product.save();
  removed.forEach(removeFile);
  ok(res, product, {}, "Product updated");
});

router.patch("/:id", async (req, res) => {
  const update = {};
  if (req.body.status !== undefined) update.status = Number(req.body.status);
  if (req.body.is_bestseller !== undefined) update.is_bestseller = Number(req.body.is_bestseller);
  if (req.body.is_deal !== undefined) update.is_deal = Number(req.body.is_deal);
  const product = await Product.findByIdAndUpdate(req.params.id, update, { returnDocument: "after" });
  if (!product) return fail(res, 404, "Product not found");
  ok(res, product);
});

router.delete("/:id", async (req, res) => {
  const product = await Product.findByIdAndDelete(req.params.id);
  if (!product) return fail(res, 404, "Product not found");
  product.images.forEach((img) => removeFile(img.image_path));
  ok(res, null, {}, "Product deleted");
});

module.exports = router;
