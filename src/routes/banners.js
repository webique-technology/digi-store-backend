const router = require("express").Router();
const auth = require("../middleware/auth");
const { upload, removeFile } = require("../middleware/upload");
const Banner = require("../models/Banner");
const { ok, fail } = require("../utils/respond");

router.use(auth);

const bannerUpload = upload("banners").fields([
  { name: "image_desktop", maxCount: 1 },
  { name: "image_mobile", maxCount: 1 },
]);

const fileOf = (req, name) => req.files?.[name]?.[0]?.relPath;

const readFields = (body) => ({
  title: body.title || "",
  subtitle: body.subtitle || "",
  link_url: body.link_url || "",
  sort_order: Number(body.sort_order) || 0,
  status: body.status === undefined ? 1 : Number(body.status),
  start_date: body.start_date || null,
  end_date: body.end_date || null,
});

router.get("/", async (req, res) => {
  ok(res, await Banner.find().sort({ sort_order: 1, createdAt: -1 }));
});

router.get("/:id", async (req, res) => {
  const banner = await Banner.findById(req.params.id);
  if (!banner) return fail(res, 404, "Banner not found");
  ok(res, banner);
});

router.post("/", bannerUpload, async (req, res) => {
  const desktop = fileOf(req, "image_desktop");
  if (!desktop) {
    removeFile(fileOf(req, "image_mobile"));
    return fail(res, 422, "Please check the form", { image_desktop: "Desktop image is required" });
  }
  const banner = await Banner.create({ ...readFields(req.body), image_desktop: desktop, image_mobile: fileOf(req, "image_mobile") || null });
  ok(res, banner, {}, "Banner created");
});

router.post("/:id", bannerUpload, async (req, res) => {
  const banner = await Banner.findById(req.params.id);
  if (!banner) return fail(res, 404, "Banner not found");

  const old = [];
  const desktop = fileOf(req, "image_desktop");
  const mobile = fileOf(req, "image_mobile");
  banner.set(readFields(req.body));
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
  const banner = await Banner.findByIdAndUpdate(req.params.id, { status: Number(req.body.status) }, { new: true });
  if (!banner) return fail(res, 404, "Banner not found");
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
