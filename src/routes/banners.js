const router = require("express").Router();
const mongoose = require("mongoose");
const auth = require("../middleware/auth");
const { upload, removeFile } = require("../middleware/upload");
const Banner = require("../models/Banner");
const Category = require("../models/Category");
const Product = require("../models/Product");
const { ok, fail } = require("../utils/respond");

router.use(auth);

const bannerUpload = upload("banners").fields([
  { name: "image_desktop", maxCount: 1 },
  { name: "image_mobile", maxCount: 1 },
]);

const PLACEMENT_LABELS = { hero: "Hero", promo: "Promo", bestseller_side: "Best sellers side" };
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const fileOf = (req, name) => req.files?.[name]?.[0]?.relPath;
const str = (v) => String(v ?? "").trim();
const isOn = (v) => v === true || v === 1 || v === "1" || v === "true";

async function readFields(body) {
  const errors = {};
  const placement = str(body.placement) || "hero";
  const link_type = str(body.link_type) || "url";
  const link_ref = link_type === "url" ? "" : str(body.link_ref);
  let link_url = str(body.link_url);

  if (!Banner.PLACEMENTS.includes(placement)) errors.placement = "Choose a valid placement";

  if (link_type === "category") {
    if (!link_ref) errors.link_ref = "Choose a category";
    else if (!(await Category.exists({ slug: link_ref }))) errors.link_ref = "Category not found";
    else link_url = `/products?category=${link_ref}`;
  } else if (link_type === "product") {
    if (!link_ref) errors.link_ref = "Choose a product";
    else if (!(await Product.exists({ slug: link_ref }))) errors.link_ref = "Product not found";
    else link_url = `/products/${link_ref}`;
  } else if (link_type === "url") {
    // "//host" is protocol-relative, so it would leave the site
    if (link_url && !/^(\/(?!\/)|https:\/\/)/.test(link_url)) errors.link_url = "Link must start with / or https://";
  } else {
    errors.link_type = "Choose a valid link type";
  }

  const start_date = str(body.start_date) || null;
  // A date-only end date should include that whole day
  const end_date = DATE_ONLY.test(str(body.end_date)) ? `${str(body.end_date)}T23:59:59.999Z` : str(body.end_date) || null;
  if (start_date && Number.isNaN(Date.parse(start_date))) errors.start_date = "Enter a valid date";
  if (end_date && Number.isNaN(Date.parse(end_date))) errors.end_date = "Enter a valid date";
  else if (start_date && end_date && new Date(end_date) < new Date(start_date)) errors.end_date = "End date must be after start date";

  const fields = {
    placement,
    title: str(body.title),
    subtitle: str(body.subtitle),
    cta_label: str(body.cta_label),
    alt_text: str(body.alt_text),
    show_text: body.show_text === undefined ? true : isOn(body.show_text),
    link_type,
    link_ref,
    link_url,
    status: body.status === undefined ? 1 : Number(body.status) ? 1 : 0,
    start_date,
    end_date,
  };
  if (body.sort_order !== undefined && body.sort_order !== "") fields.sort_order = Number(body.sort_order) || 0;
  return { errors, fields };
}

async function slotError(placement, status, excludeId) {
  const limit = Banner.SLOT_LIMITS[placement];
  if (!limit || status !== 1) return null;
  const filter = { placement, status: 1 };
  if (excludeId) filter._id = { $ne: excludeId };
  const active = await Banner.countDocuments(filter);
  return active >= limit ? `${PLACEMENT_LABELS[placement]} already has ${limit} active banners` : null;
}

async function nextSortOrder(placement) {
  const last = await Banner.findOne(Banner.inPlacement(placement)).sort({ sort_order: -1 }).select("sort_order");
  return last ? last.sort_order + 1 : 0;
}

router.get("/", async (req, res) => {
  const { placement } = req.query;
  if (placement && !Banner.PLACEMENTS.includes(placement)) return fail(res, 422, "Invalid placement");
  const filter = placement ? Banner.inPlacement(placement) : {};
  ok(res, await Banner.find(filter).sort({ sort_order: 1, createdAt: -1 }));
});

router.post("/reorder", async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
  if (!ids.length || new Set(ids).size !== ids.length || !ids.every((id) => mongoose.isValidObjectId(id)))
    return fail(res, 422, "Send a list of banner ids");
  const banners = await Banner.find({ _id: { $in: ids } }).select("placement");
  if (banners.length !== ids.length) return fail(res, 422, "Some banners were not found");
  if (new Set(banners.map((b) => b.placement)).size > 1) return fail(res, 422, "Banners must belong to the same placement");
  await Banner.bulkWrite(ids.map((id, i) => ({ updateOne: { filter: { _id: id }, update: { $set: { sort_order: i } } } })));
  ok(res, null, {}, "Order updated");
});

router.get("/:id", async (req, res) => {
  const banner = await Banner.findById(req.params.id);
  if (!banner) return fail(res, 404, "Banner not found");
  ok(res, banner);
});

router.post("/", bannerUpload, async (req, res) => {
  const desktop = fileOf(req, "image_desktop");
  const mobile = fileOf(req, "image_mobile");
  const discard = () => [desktop, mobile].forEach(removeFile);

  const { errors, fields } = await readFields(req.body);
  if (!desktop) errors.image_desktop = "Desktop image is required";
  if (Object.keys(errors).length) {
    discard();
    return fail(res, 422, "Please check the form", errors);
  }
  const slot = await slotError(fields.placement, fields.status);
  if (slot) {
    discard();
    return fail(res, 422, slot, { status: slot });
  }
  if (fields.sort_order === undefined) fields.sort_order = await nextSortOrder(fields.placement);

  const banner = await Banner.create({ ...fields, image_desktop: desktop, image_mobile: mobile || null });
  ok(res, banner, {}, "Banner created");
});

router.post("/:id", bannerUpload, async (req, res) => {
  const desktop = fileOf(req, "image_desktop");
  const mobile = fileOf(req, "image_mobile");
  const discard = () => [desktop, mobile].forEach(removeFile);

  const banner = await Banner.findById(req.params.id);
  if (!banner) {
    discard();
    return fail(res, 404, "Banner not found");
  }
  const { errors, fields } = await readFields(req.body);
  if (Object.keys(errors).length) {
    discard();
    return fail(res, 422, "Please check the form", errors);
  }
  const slot = await slotError(fields.placement, fields.status, banner._id);
  if (slot) {
    discard();
    return fail(res, 422, slot, { status: slot });
  }
  if (fields.sort_order === undefined && fields.placement !== banner.placement)
    fields.sort_order = await nextSortOrder(fields.placement);

  const old = [];
  banner.set(fields);
  if (desktop) {
    old.push(banner.image_desktop);
    banner.image_desktop = desktop;
  }
  if (mobile || req.body.remove_mobile === "1") {
    old.push(banner.image_mobile);
    banner.image_mobile = mobile || null;
  }
  await banner.save();
  old.forEach(removeFile);
  ok(res, banner, {}, "Banner updated");
});

router.patch("/:id", async (req, res) => {
  const banner = await Banner.findById(req.params.id);
  if (!banner) return fail(res, 404, "Banner not found");
  const status = Number(req.body.status) ? 1 : 0;
  const slot = await slotError(banner.placement, status, banner._id);
  if (slot) return fail(res, 422, slot, { status: slot });
  banner.status = status;
  await banner.save();
  ok(res, banner);
});

router.delete("/:id", async (req, res) => {
  const banner = await Banner.findByIdAndDelete(req.params.id);
  if (!banner) return fail(res, 404, "Banner not found");
  removeFile(banner.image_desktop);
  removeFile(banner.image_mobile);
  ok(res, null, {}, "Banner deleted");
});

module.exports = router;
