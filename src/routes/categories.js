const router = require("express").Router();
const auth = require("../middleware/auth");
const { upload, removeFile } = require("../middleware/upload");
const Category = require("../models/Category");
const Product = require("../models/Product");
const { ok, fail, slugify } = require("../utils/respond");

router.use(auth);

// Accepts JSON or multipart (with optional "image" file and remove_image="1")
const imageUpload = upload("categories").single("image");

const readFields = (req, res) => {
  const name = String(req.body.name || "").trim();
  if (!name) {
    removeFile(req.file?.relPath);
    fail(res, 422, "Please check the form", { name: "Required" });
    return null;
  }
  return { name, slug: slugify(name), status: req.body.status === undefined ? 1 : Number(req.body.status) };
};

router.get("/", async (req, res) => {
  const [categories, counts] = await Promise.all([
    Category.find().sort({ name: 1 }),
    Product.aggregate([{ $group: { _id: "$category", n: { $sum: 1 } } }]),
  ]);
  const countMap = Object.fromEntries(counts.map((c) => [String(c._id), c.n]));
  ok(res, categories.map((c) => ({ ...c.toJSON(), product_count: countMap[c.id] || 0 })));
});

router.post("/", imageUpload, async (req, res) => {
  const fields = readFields(req, res);
  if (!fields) return;
  try {
    const category = await Category.create({ ...fields, image: req.file?.relPath || null });
    ok(res, category, {}, "Category created");
  } catch (err) {
    removeFile(req.file?.relPath);
    throw err;
  }
});

router.put("/:id", imageUpload, async (req, res) => {
  const fields = readFields(req, res);
  if (!fields) return;
  const category = await Category.findById(req.params.id);
  if (!category) {
    removeFile(req.file?.relPath);
    return fail(res, 404, "Category not found");
  }

  const oldImage = category.image;
  category.set(fields);
  if (req.file) category.image = req.file.relPath;
  else if (req.body.remove_image === "1") category.image = null;

  try {
    await category.save();
  } catch (err) {
    removeFile(req.file?.relPath);
    throw err;
  }
  if (oldImage && oldImage !== category.image) removeFile(oldImage);
  ok(res, category, {}, "Category updated");
});

router.delete("/:id", async (req, res) => {
  if (await Product.exists({ category: req.params.id }))
    return fail(res, 422, "Move or delete the products in this category first");
  const category = await Category.findByIdAndDelete(req.params.id);
  if (!category) return fail(res, 404, "Category not found");
  removeFile(category.image);
  ok(res, null, {}, "Category deleted");
});

module.exports = router;
