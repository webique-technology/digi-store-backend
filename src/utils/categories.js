const mongoose = require("mongoose");
const Category = require("../models/Category");
const Product = require("../models/Product");
const { slugify } = require("./respond");

const isId = (v) => mongoose.isValidObjectId(v);

const uniqueCategorySlug = async (text, exceptId) => {
  const base = slugify(text) || "category";
  let slug = base;
  for (let i = 2; await Category.exists({ slug, _id: { $ne: exceptId } }); i++) slug = `${base}-${i}`;
  return slug;
};

// Returns { errors, category, subcategory } for a product's category/subcategory pair
const resolveProductCategories = async (categoryId, subcategoryId) => {
  const errors = {};
  if (!categoryId) return { errors: { category_id: "Required" } };
  const category = isId(categoryId) ? await Category.findById(categoryId) : null;
  if (!category) return { errors: { category_id: "Category not found" } };
  if (category.parent) return { errors: { category_id: "Choose a top-level category" } };

  const hasChildren = await Category.exists({ parent: category._id });
  let subcategory = null;
  if (subcategoryId) {
    subcategory = isId(subcategoryId) ? await Category.findById(subcategoryId) : null;
    if (!subcategory || String(subcategory.parent) !== String(category._id))
      errors.subcategory_id = `Choose a subcategory of ${category.name}`;
  } else if (hasChildren) {
    errors.subcategory_id = "Required";
  }
  return { errors, category, subcategory };
};

// Categories hidden directly or through a hidden parent
const hiddenCategoryIds = async () => {
  const hidden = await Category.find({ status: { $ne: 1 } }, "_id");
  const ids = hidden.map((c) => c._id);
  if (!ids.length) return ids;
  const children = await Category.find({ parent: { $in: ids } }, "_id");
  return [...ids, ...children.map((c) => c._id)];
};

// Map of categoryId -> product count; parents count via `category`, subcategories via `subcategory`
const productCounts = async (match = {}) => {
  const [byCategory, bySub] = await Promise.all([
    Product.aggregate([{ $match: match }, { $group: { _id: "$category", n: { $sum: 1 } } }]),
    Product.aggregate([{ $match: { ...match, subcategory: { $ne: null } } }, { $group: { _id: "$subcategory", n: { $sum: 1 } } }]),
  ]);
  const map = {};
  for (const c of [...byCategory, ...bySub]) if (c._id) map[String(c._id)] = c.n;
  return map;
};

module.exports = { isId, uniqueCategorySlug, resolveProductCategories, hiddenCategoryIds, productCounts };
