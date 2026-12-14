const router = require("express").Router();
const mongoose = require("mongoose");
const auth = require("../middleware/auth");
const Video = require("../models/Video");
const Product = require("../models/Product");
const { ok, fail } = require("../utils/respond");

router.use(auth);

const MAX_ACTIVE = 12;
const CAP_MESSAGE = `Only ${MAX_ACTIVE} videos can be active at a time. Deactivate another video first.`;
const PRODUCT_FIELDS = "title slug status";

const isId = (v) => mongoose.isValidObjectId(v);
const statusOf = (v) => (Number(v) === 1 ? 1 : 0);
const activeCount = (exceptId) => Video.countDocuments(exceptId ? { status: 1, _id: { $ne: exceptId } } : { status: 1 });

const serialize = (video) => {
  const p = video.product;
  return { ...video.toJSON(), product: p ? { id: p.id, title: p.title, slug: p.slug, status: p.status } : null };
};

const findVideo = (id) => (isId(id) ? Video.findById(id).populate("product", PRODUCT_FIELDS) : null);

const readFields = async (body, exceptId) => {
  const errors = {};
  const raw = String(body.url || "").trim();
  const youtube_id = raw.length <= 500 ? Video.parseYouTubeId(raw) : null;
  if (!youtube_id) errors.url = "Enter a valid YouTube link";
  else if (await Video.exists(exceptId ? { youtube_id, _id: { $ne: exceptId } } : { youtube_id }))
    errors.url = "This video has already been added";

  const title = String(body.title || "").trim();
  if (title.length > 200) errors.title = "Keep it under 200 characters";

  const product = body.product_id ? String(body.product_id) : null;
  if (product && !(isId(product) && (await Product.exists({ _id: product })))) errors.product_id = "Product not found";

  const url = raw === youtube_id ? `https://www.youtube.com/watch?v=${youtube_id}` : raw;
  return { errors, fields: { url, youtube_id, title, product } };
};

router.get("/", async (req, res) => {
  const videos = await Video.find().sort({ sort_order: 1, createdAt: -1 }).populate("product", PRODUCT_FIELDS);
  ok(res, videos.map(serialize));
});

// Body: { ids: [...] } in their new order
router.post("/reorder", async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.filter(isId) : [];
  if (!ids.length) return fail(res, 422, "Nothing to reorder");
  await Video.bulkWrite(ids.map((id, i) => ({ updateOne: { filter: { _id: id }, update: { sort_order: i } } })));
  ok(res, null, {}, "Order saved");
});

router.get("/:id", async (req, res) => {
  const video = await findVideo(req.params.id);
  if (!video) return fail(res, 404, "Video not found");
  ok(res, serialize(video));
});

router.post("/", async (req, res) => {
  const { errors, fields } = await readFields(req.body);
  const status = req.body.status === undefined ? 1 : statusOf(req.body.status);
  if (status && (await activeCount()) >= MAX_ACTIVE) errors.status = CAP_MESSAGE;
  if (Object.keys(errors).length) return fail(res, 422, "Please check the form", errors);

  const last = await Video.findOne().sort({ sort_order: -1 }).select("sort_order");
  const video = await Video.create({ ...fields, status, sort_order: last ? last.sort_order + 1 : 0 });
  await video.populate("product", PRODUCT_FIELDS);
  ok(res, serialize(video), {}, "Video added");
});

router.put("/:id", async (req, res) => {
  const video = await findVideo(req.params.id);
  if (!video) return fail(res, 404, "Video not found");

  const { errors, fields } = await readFields(req.body, video._id);
  if (req.body.status !== undefined) {
    fields.status = statusOf(req.body.status);
    if (fields.status && !video.status && (await activeCount(video._id)) >= MAX_ACTIVE) errors.status = CAP_MESSAGE;
  }
  if (Object.keys(errors).length) return fail(res, 422, "Please check the form", errors);

  video.set(fields);
  await video.save();
  await video.populate("product", PRODUCT_FIELDS);
  ok(res, serialize(video), {}, "Video updated");
});

router.patch("/:id", async (req, res) => {
  const video = await findVideo(req.params.id);
  if (!video) return fail(res, 404, "Video not found");
  const status = statusOf(req.body.status);
  if (status && !video.status && (await activeCount(video._id)) >= MAX_ACTIVE)
    return fail(res, 422, CAP_MESSAGE, { status: CAP_MESSAGE });
  video.status = status;
  await video.save();
  ok(res, serialize(video));
});

router.delete("/:id", async (req, res) => {
  const video = isId(req.params.id) ? await Video.findByIdAndDelete(req.params.id) : null;
  if (!video) return fail(res, 404, "Video not found");
  ok(res, null, {}, "Video deleted");
});

module.exports = router;
