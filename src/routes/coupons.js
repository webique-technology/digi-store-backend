const router = require("express").Router();
const auth = require("../middleware/auth");
const Coupon = require("../models/Coupon");
const { ok, fail } = require("../utils/respond");

router.use(auth);

const blankToNull = (v) => (v === undefined || v === "" ? null : v);

const readFields = (b) => ({
  code: b.code,
  type: b.type,
  value: b.value,
  min_order: blankToNull(b.min_order) ?? 0,
  max_discount: blankToNull(b.max_discount),
  usage_limit: blankToNull(b.usage_limit),
  expires_at: blankToNull(b.expires_at),
  status: b.status ?? 1,
});

router.get("/", async (req, res) => {
  ok(res, await Coupon.find().sort({ createdAt: -1 }));
});

router.post("/", async (req, res) => {
  const coupon = await Coupon.create(readFields(req.body));
  ok(res, coupon, {}, "Coupon created");
});

router.put("/:id", async (req, res) => {
  const coupon = await Coupon.findByIdAndUpdate(req.params.id, readFields(req.body), { returnDocument: "after", runValidators: true });
  if (!coupon) return fail(res, 404, "Coupon not found");
  ok(res, coupon, {}, "Coupon updated");
});

router.patch("/:id", async (req, res) => {
  const coupon = await Coupon.findByIdAndUpdate(req.params.id, { status: Number(req.body.status) }, { returnDocument: "after" });
  if (!coupon) return fail(res, 404, "Coupon not found");
  ok(res, coupon);
});

router.delete("/:id", async (req, res) => {
  const coupon = await Coupon.findByIdAndDelete(req.params.id);
  if (!coupon) return fail(res, 404, "Coupon not found");
  ok(res, null, {}, "Coupon deleted");
});

module.exports = router;
