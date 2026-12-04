const router = require("express").Router();
const auth = require("../middleware/auth");
const { upload, removeFile } = require("../middleware/upload");
const Category = require("../models/Category");
const Product = require("../models/Product");
const { ok, fail, slugify } = require("../utils/respond");
const { isId, uniqueCategorySlug, productCounts } = require("../utils/categories");

router.use(auth);

// Accepts JSON or multipart (with optional "image" file and remove_image="1")
const imageUpload = upload("categories").single("image");

const bool = (v) => v === true || v === 1 || v === "1" || v === "true";
const has = (body, key) => body[key] !== undefined;

// Only fields present in the body are returned, so partial updates keep existing values
const readFields = (body) => {
  const errors = {};
  const fields = {};
  const name = String(body.name || "").trim();
  if (!name) errors.name = "Required";
  else if (name.length > 100) errors.name = "Keep it under 100 characters";
  fields.name = name;

  if (has(body, "slug") && String(body.slug).trim()) {
    fields.slug = slugify(body.slug);
    if (!fields.slug) errors.slug = "Use letters or numbers";
  }
  if (has(body, "parent_id")) fields.parent = body.parent_id && body.parent_id !== "null" ? body.parent_id : null;
  if (has(body, "sort_order")) fields.sort_order = Number(body.sort_order) || 0;
  if (has(body, "status")) fields.status = Number(body.status) === 1 ? 1 : 0;
  if (has(body, "show_in_menu")) fields.show_in_menu = bool(body.show_in_menu);
  for (const key of ["description", "meta_title", "meta_description"])
    if (has(body, key)) fields[key] = String(body[key] || "").trim();
  if (fields.meta_title?.length > 70) errors.meta_title = "Keep it under 70 characters";
  if (fields.meta_description?.length > 170) errors.meta_description = "Keep it under 170 characters";
  return { errors, fields };
};

// Validates the requested parent for a category (null = top level)
const checkParent = async (parentId, category) => {
  if (!parentId) return null;
  if (!isId(parentId)) return "Parent category not found";
  if (category && String(parentId) === String(category._id)) return "A category can't be its own parent";
  const parent = await Category.findById(parentId);
  if (!parent) return "Parent category not found";
  if (parent.parent) return "Subcategories can't have their own subcategories";
  if (category && (await Category.exists({ parent: category._id })))
    return "Move this category's subcategories out first";
  return null;
};

const checkSlug = async (slug, exceptId) =>
  (await Category.exists({ slug, _id: { $ne: exceptId } })) ? "This URL is already used by another category" : null;

const nextSortOrder = async (parent) => {
  const last = await Category.findOne({ parent }).sort({ sort_order: -1 });
  return last ? last.sort_order + 1 : 0;
};

// Keeps products consistent when a category moves between levels or parents
const moveProducts = async (category, oldParent) => {
  const id = category._id;
  const newParent = category.parent;
  if (!oldParent && newParent) await Product.updateMany({ category: id }, { category: newParent, subcategory: id });
  else if (oldParent && !newParent) await Product.updateMany({ subcategory: id }, { category: id, subcategory: null });
  else if (oldParent && newParent) await Product.updateMany({ subcategory: id }, { category: newParent });
};

const withCounts = async (categories) => {
  const [counts, unassigned, children] = await Promise.all([
    productCounts(),
    Product.aggregate([{ $match: { subcategory: null } }, { $group: { _id: "$category", n: { $sum: 1 } } }]),
    Category.aggregate([{ $match: { parent: { $ne: null } } }, { $group: { _id: "$parent", n: { $sum: 1 } } }]),
  ]);
  const unassignedMap = Object.fromEntries(unassigned.map((c) => [String(c._id), c.n]));
  const childMap = Object.fromEntries(children.map((c) => [String(c._id), c.n]));
  return categories.map((c) => {
    const childCount = childMap[c.id] || 0;
    return {
      ...c.toJSON(),
      product_count: counts[c.id] || 0,
      child_count: childCount,
      // Products left directly on a category that has since gained subcategories
      unassigned_count: !c.parent && childCount ? unassignedMap[c.id] || 0 : 0,
    };
  });
};

router.get("/", async (req, res) => {
  const categories = await Category.find().sort({ sort_order: 1, name: 1 });
  ok(res, await withCounts(categories));
});

router.get("/:id", async (req, res) => {
  const category = isId(req.params.id) ? await Category.findById(req.params.id) : null;
  if (!category) return fail(res, 404, "Category not found");
  const [row] = await withCounts([category]);
  ok(res, row);
});

router.post("/", imageUpload, async (req, res) => {
  const { errors, fields } = readFields(req.body);
  if (!errors.parent_id && fields.parent) {
    const err = await checkParent(fields.parent);
    if (err) errors.parent_id = err;
  }
  if (fields.slug && !errors.slug) {
    const err = await checkSlug(fields.slug);
    if (err) errors.slug = err;
  }
  if (Object.keys(errors).length) {
    removeFile(req.file?.relPath);
    return fail(res, 422, "Please check the form", errors);
  }

  fields.parent = fields.parent || null;
  if (!fields.slug) fields.slug = await uniqueCategorySlug(fields.name);
  if (!has(req.body, "sort_order")) fields.sort_order = await nextSortOrder(fields.parent);

  let category;
  try {
    category = await Category.create({ ...fields, image: req.file?.relPath || null });
  } catch (err) {
    removeFile(req.file?.relPath);
    throw err;
  }

  // First subcategory: optionally move the parent's existing products into it
  if (category.parent && bool(req.body.adopt_products))
    await Product.updateMany({ category: category.parent, subcategory: null }, { subcategory: category._id });

  ok(res, category, {}, "Category created");
});

router.put("/:id", imageUpload, async (req, res) => {
  const category = isId(req.params.id) ? await Category.findById(req.params.id) : null;
  if (!category) {
    removeFile(req.file?.relPath);
    return fail(res, 404, "Category not found");
  }

  const { errors, fields } = readFields(req.body);
  const parentChanged = "parent" in fields && String(fields.parent || "") !== String(category.parent || "");
  if (parentChanged && fields.parent) {
    const err = await checkParent(fields.parent, category);
    if (err) errors.parent_id = err;
  }
  if (fields.slug && !errors.slug && fields.slug !== category.slug) {
    const err = await checkSlug(fields.slug, category._id);
    if (err) errors.slug = err;
  }
  if (Object.keys(errors).length) {
    removeFile(req.file?.relPath);
    return fail(res, 422, "Please check the form", errors);
  }

  const oldImage = category.image;
  const oldParent = category.parent;
  if (parentChanged && !has(req.body, "sort_order")) fields.sort_order = await nextSortOrder(fields.parent || null);
  category.set(fields);
  if (req.file) category.image = req.file.relPath;
  else if (req.body.remove_image === "1") category.image = null;

  try {
    await category.save();
  } catch (err) {
    removeFile(req.file?.relPath);
    throw err;
  }
  if (parentChanged) await moveProducts(category, oldParent);
  if (oldImage && oldImage !== category.image) removeFile(oldImage);
  ok(res, category, {}, "Category updated");
});

router.patch("/:id", async (req, res) => {
  const update = {};
  if (has(req.body, "status")) update.status = Number(req.body.status) === 1 ? 1 : 0;
  if (has(req.body, "show_in_menu")) update.show_in_menu = bool(req.body.show_in_menu);
  if (has(req.body, "sort_order")) update.sort_order = Number(req.body.sort_order) || 0;
  const category = isId(req.params.id) ? await Category.findByIdAndUpdate(req.params.id, update, { returnDocument: "after" }) : null;
  if (!category) return fail(res, 404, "Category not found");
  ok(res, category);
});

// Body: { ids: [...] } — siblings in their new order
router.post("/reorder", async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.filter(isId) : [];
  if (!ids.length) return fail(res, 422, "Nothing to reorder");
  const categories = await Category.find({ _id: { $in: ids } }, "parent");
  const parents = new Set(categories.map((c) => String(c.parent || "")));
  if (categories.length !== ids.length || parents.size !== 1)
    return fail(res, 422, "Only categories under the same parent can be reordered together");
  await Category.bulkWrite(ids.map((id, i) => ({ updateOne: { filter: { _id: id }, update: { sort_order: i } } })));
  ok(res, null, {}, "Order saved");
});

router.delete("/:id", async (req, res) => {
  if (!isId(req.params.id)) return fail(res, 404, "Category not found");
  if (await Category.exists({ parent: req.params.id }))
    return fail(res, 422, "Move or delete the subcategories in this category first");
  if (await Product.exists({ $or: [{ category: req.params.id }, { subcategory: req.params.id }] }))
    return fail(res, 422, "Move or delete the products in this category first");
  const category = await Category.findByIdAndDelete(req.params.id);
  if (!category) return fail(res, 404, "Category not found");
  removeFile(category.image);
  ok(res, null, {}, "Category deleted");
});

module.exports = router;
