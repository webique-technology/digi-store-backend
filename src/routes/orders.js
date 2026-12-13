const router = require("express").Router();
const auth = require("../middleware/auth");
const Order = require("../models/Order");
const Product = require("../models/Product");
const Coupon = require("../models/Coupon");
const { ok, fail, paginate, pageMeta, escapeRegex } = require("../utils/respond");

router.use(auth);

const STATUSES = ["new", "confirmed", "shipped", "delivered", "cancelled"];

router.get("/", async (req, res) => {
  const { status, q } = req.query;
  const { page, limit, skip } = paginate(req.query, 100);
  const base = {};
  if (q) {
    const rx = { $regex: escapeRegex(q), $options: "i" };
    base.$or = [{ order_number: rx }, { customer_name: rx }, { phone: rx }];
  }
  const filter = STATUSES.includes(status) ? { ...base, status } : base;

  const [rows, total, grouped] = await Promise.all([
    Order.find(filter).sort({ created_at: -1 }).skip(skip).limit(limit),
    Order.countDocuments(filter),
    Order.aggregate([{ $match: base }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
  ]);
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const g of grouped) counts[g._id] = g.n;
  counts.all = grouped.reduce((n, g) => n + g.n, 0);
  ok(res, rows, { ...pageMeta(total, page, limit), counts });
});

router.get("/:id", async (req, res) => {
  const order = await Order.findById(req.params.id);
  if (!order) return fail(res, 404, "Order not found");
  ok(res, order);
});

router.patch("/:id", async (req, res) => {
  const { status } = req.body;
  if (!STATUSES.includes(status)) return fail(res, 422, "Invalid status", { status: "Invalid status" });

  const order = await Order.findById(req.params.id);
  if (!order) return fail(res, 404, "Order not found");
  if (order.status === "cancelled") return fail(res, 422, "Cancelled orders cannot be changed");

  if (status === "cancelled") {
    for (const i of order.items) await Product.updateOne({ _id: i.product }, { $inc: { stock: i.qty } });
    if (order.coupon_code) await Coupon.updateOne({ code: order.coupon_code, used_count: { $gt: 0 } }, { $inc: { used_count: -1 } });
  }

  order.status = status;
  await order.save();
  ok(res, order, {}, "Order updated");
});

module.exports = router;
