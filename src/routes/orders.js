const router = require("express").Router();
const auth = require("../middleware/auth");
const Order = require("../models/Order");
const Product = require("../models/Product");
const Coupon = require("../models/Coupon");
const { ok, fail, paginate, pageMeta, escapeRegex } = require("../utils/respond");
const payments = require("../services/payments");
const PaymentEvent = require("../models/PaymentEvent");
const shipping = require("../services/shipping");
const sms = require("../services/sms");
const stcs = require("../utils/stcs");

router.use(auth);

const STATUSES = ["new", "confirmed", "shipped", "delivered", "cancelled"];

router.get("/", async (req, res) => {
  const { status, q } = req.query;
  const { page, limit, skip } = paginate(req.query, 100);
  // Online orders only reach the admin list once paid (or flagged for review); unpaid attempts stay hidden
  const base = { payment_status: { $nin: ["pending", "failed", "expired"] } };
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
  let order = await Order.findById(req.params.id);
  if (!order) return fail(res, 404, "Order not found");
  if (["INITIATING", "PENDING"].includes(order.refund?.state)) order = await payments.syncRefund(order._id, { source: "admin" });
  ok(res, order);
});

// Cancels a paid PhonePe order and refunds the full amount. Repeat calls return the refund already in progress.
router.post("/:id/cancel-refund", async (req, res) => {
  const order = await payments.cancelAndRefund(req.params.id, req.admin.email || req.admin.phone || String(req.admin._id));
  const state = order.refund?.state;
  const message = state === "FAILED" ? "Order cancelled, but PhonePe rejected the refund" : state === "COMPLETED" ? "Order cancelled and refunded" : "Order cancelled. Refund initiated with PhonePe";
  ok(res, order, {}, message);
});

// Audit trail for one order: our payment/refund events and the webhooks PhonePe sent, oldest first
router.get("/:id/payment-events", async (req, res) => {
  const order = await Order.findById(req.params.id).select("_id");
  if (!order) return fail(res, 404, "Order not found");
  const events = await PaymentEvent.find({ order: order._id }).sort({ created_at: 1 }).limit(500);
  ok(res, events);
});

router.post("/:id/refund/retry", async (req, res) => {
  const order = await payments.retryRefund(req.params.id, req.admin.email || req.admin.phone || String(req.admin._id));
  ok(res, order, {}, order.refund?.state === "FAILED" ? "PhonePe rejected the refund again" : "Refund updated");
});

router.patch("/:id", async (req, res) => {
  const { status } = req.body;
  if (!STATUSES.includes(status)) return fail(res, 422, "Invalid status", { status: "Invalid status" });

  const order = await Order.findById(req.params.id);
  if (!order) return fail(res, 404, "Order not found");
  if (order.status === "cancelled") return fail(res, 422, "Cancelled orders cannot be changed");
  if (order.payment_status === "pending") return fail(res, 422, "This order is still waiting for payment");
  if (status === "cancelled" && order.payment_method === "phonepe" && order.payment_status === "paid")
    return fail(res, 422, "Use Cancel & refund for paid PhonePe orders");

  if (status === "cancelled") {
    for (const i of order.items) await Product.updateOne({ _id: i.product }, { $inc: { stock: i.qty } });
    if (order.coupon_code) await Coupon.updateOne({ code: order.coupon_code, used_count: { $gt: 0 } }, { $inc: { used_count: -1 } });
  }

  order.status = status;
  await order.save();
  if (status === "delivered") sms.notifyOrder(order._id, "delivered");
  ok(res, order, {}, "Order updated");
});

// Sets or clears the courier AWB. Setting one moves a new/confirmed order to shipped and fetches tracking.
router.put("/:id/shipment", async (req, res) => {
  const awb = String(req.body.awb || "").replace(/\s+/g, "");
  if (awb && !/^[A-Za-z0-9-]{4,30}$/.test(awb))
    return fail(res, 422, "Enter a valid AWB number", { awb: "Use letters, digits or dashes only" });

  const order = await Order.findById(req.params.id);
  if (!order) return fail(res, 404, "Order not found");
  if (order.status === "cancelled") return fail(res, 422, "Cancelled orders cannot be shipped");
  if (order.payment_status === "pending") return fail(res, 422, "This order is still waiting for payment");

  if (!awb) {
    order.shipment = undefined;
    await order.save();
    return ok(res, order, {}, "AWB removed");
  }

  const prev = order.shipment?.awb ? order.shipment : null;
  if (prev?.awb !== awb) {
    order.shipment = { courier: shipping.COURIER, awb, shipped_at: prev?.shipped_at || new Date() };
  }
  if (["new", "confirmed"].includes(order.status)) order.status = "shipped";
  await order.save();
  if (order.status === "shipped") sms.notifyOrder(order._id, "shipped");

  const { order: synced, error } = await shipping.syncTracking(order, { force: true });
  ok(res, synced, error ? { tracking_error: error } : {}, "AWB saved");
});

router.post("/:id/tracking", async (req, res) => {
  const order = await Order.findById(req.params.id);
  if (!order) return fail(res, 404, "Order not found");
  if (!order.shipment?.awb) return fail(res, 422, "Add an AWB number first");
  const { order: synced, error } = await shipping.syncTracking(order, { force: true });
  ok(res, synced, error ? { tracking_error: error } : {});
});

// Delivery proof image for one tracking event; only IDs the courier gave for this order are fetched
router.get("/:id/tracking/proof", async (req, res) => {
  const id = String(req.query.image_id || "");
  const order = await Order.findById(req.params.id);
  if (!order) return fail(res, 404, "Order not found");
  if (!id || !(order.shipment?.tracking?.events || []).some((e) => e.image_id === id)) return fail(res, 404, "Proof not found");
  try {
    const jpg = await stcs.proofImage(id);
    ok(res, { src: `data:image/jpeg;base64,${jpg.toString("base64")}` });
  } catch (err) {
    req.log.warn({ err }, "Courier proof image failed");
    fail(res, 502, err instanceof stcs.CourierError && !err.retryable ? err.message : "Couldn't fetch the delivery proof right now");
  }
});

module.exports = router;
