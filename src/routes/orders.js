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
  const filter = {};
  if (status) filter.status = status;
  if (q) {
    const rx = { $regex: escapeRegex(q), $options: "i" };
    filter.$or = [{ order_number: rx }, { customer_name: rx }, { phone: rx }];
  }

  const [rows, total] = await Promise.all([
    Order.find(filter).sort({ created_at: -1 }).skip(skip).limit(limit),
    Order.countDocuments(filter),
  ]);
  ok(res, rows, pageMeta(total, page, limit));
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
