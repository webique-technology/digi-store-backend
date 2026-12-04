const router = require("express").Router();
const Video = require("../models/Video");
const { ok } = require("../utils/respond");

router.get("/", async (req, res) => {
  const videos = await Video.find({ status: 1 })
    .sort({ sort_order: 1, createdAt: -1 })
    .populate({ path: "product", select: "title slug", match: { status: 1 } });
  ok(
    res,
    videos.map((v) => ({
      id: v.id,
      url: v.url,
      youtube_id: v.youtube_id,
      title: v.title,
      thumbnail: v.thumbnail,
      product: v.product ? { id: v.product.id, title: v.product.title, slug: v.product.slug } : null,
    }))
  );
});

module.exports = router;
