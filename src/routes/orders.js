const router = require("express").Router();
const mongoose = require("mongoose");
const auth = require("../middleware/auth");
const Order = require("../models/Order");
const Product = require("../models/Product");
const Coupon = require("../models/Coupon");
const { ok, fail, paginate, pageMeta, escapeRegex } = require("../utils/respond");
const payments = require("../services/payments");
const PaymentEvent = require("../models/PaymentEvent");
const shipping = require("../services/shipping");
const stcs = require("../utils/stcs");
const shiprocket = require("../utils/shiprocket");
const logger = require("../config/logger");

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

  if (status === "cancelled" && order.shipment?.provider === "shiprocket" && order.shipment.sr_order_id) {
    try {
      await shiprocket.cancelOrder(order.shipment.sr_order_id);
    } catch (err) {
      return fail(res, 502, `Couldn't cancel the Shiprocket shipment: ${err.message}`);
    }
  }

  if (status === "cancelled") {
    for (const i of order.items) await Product.updateOne({ _id: i.product }, { $inc: { stock: i.qty } });
    if (order.coupon_code) await Coupon.updateOne({ code: order.coupon_code, used_count: { $gt: 0 } }, { $inc: { used_count: -1 } });
  }

  order.status = status;
  await order.save();
  ok(res, order, {}, "Order updated");
});

const DELETE_PHRASE = "delete order";

// Orders with money or a parcel still moving have to be settled first
const deleteBlock = (order) => {
  if (order.payment_status === "pending") return "This order is still waiting for payment";
  if (["INITIATING", "PENDING"].includes(order.refund?.state)) return "The refund for this order is still being processed. Delete it once the refund completes.";
  if (order.status === "cancelled" || order.status === "delivered") return null;
  if (order.payment_method === "phonepe" && order.payment_status === "paid") return "This order is paid. Use Cancel & refund before deleting it.";
  if (order.shipment?.provider === "shiprocket" && order.shipment.sr_order_id) return "Cancel the Shiprocket shipment before deleting this order";
  return null;
};

// Permanently removes an order. Its payment events and the admin activity log are kept.
router.delete("/:id", async (req, res) => {
  if (String(req.body.confirm || "").trim().toLowerCase() !== DELETE_PHRASE)
    return fail(res, 422, `Type "${DELETE_PHRASE}" to confirm`, { confirm: `Type "${DELETE_PHRASE}" to confirm` });

  const order = await Order.findById(req.params.id);
  if (!order) return fail(res, 404, "Order not found");
  const blocked = deleteBlock(order);
  if (blocked) return fail(res, 422, blocked);

  // Matching updated_at skips the delete if a payment, refund or another admin changed the order meanwhile
  const deleted = await Order.findOneAndDelete({ _id: order._id, updated_at: order.updated_at });
  if (!deleted) return fail(res, 409, "This order was just updated. Reload and try again.");
  if (["new", "confirmed"].includes(deleted.status)) await payments.releaseStock(deleted);
  logger.info({ order: deleted.order_number, admin: String(req.admin._id) }, "Order deleted");
  ok(res, null, {}, `Order ${deleted.order_number} deleted`);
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
  if (order.shipment?.provider === "shiprocket")
    return fail(res, 422, "This order ships through Shiprocket. Cancel the Shiprocket shipment first.");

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

  const { order: synced, error } = await shipping.syncTracking(order, { force: true });
  ok(res, synced, error ? { tracking_error: error } : {}, "AWB saved");
});

// ---- Shiprocket ----

const PKG_LIMITS = { weight: [0.05, 100], length: [1, 300], breadth: [1, 300], height: [1, 300] };

// Package weight (kg) and size (cm) from the admin, checked against sane limits
const readPackage = (src) => {
  const pkg = {};
  const errors = {};
  for (const [k, [min, max]] of Object.entries(PKG_LIMITS)) {
    const v = Number(src[k]);
    if (!Number.isFinite(v) || v < min || v > max) errors[k] = `Enter ${k === "weight" ? "a weight" : `the ${k}`} between ${min} and ${max}`;
    else pkg[k] = Math.round(v * 100) / 100;
  }
  return { pkg, errors };
};

const shipBlock = (order) => {
  if (order.status === "cancelled") return "Cancelled orders cannot be shipped";
  if (["shipped", "delivered"].includes(order.status) && order.shipment?.awb) return "This order already has a shipment";
  if (order.payment_status === "pending") return "This order is still waiting for payment";
  if (order.payment_method === "phonepe" && order.payment_status !== "paid") return "Only paid PhonePe orders can be shipped";
  return null;
};

const srFail = (res, err) =>
  fail(res, err instanceof shiprocket.ShiprocketError && !err.retryable ? 422 : 502, err.message || "Shiprocket request failed");

// One PDF with the labels, invoices or manifest for several orders; orders not booked through Shiprocket are skipped
router.post("/shipments/print", async (req, res) => {
  const doc = DOCS[req.body.doc];
  if (!doc) return fail(res, 422, "Choose label, invoice or manifest");
  const ids = Array.isArray(req.body.ids) ? [...new Set(req.body.ids.map(String))] : [];
  if (!ids.length || ids.length > 50 || !ids.every((id) => mongoose.isValidObjectId(id))) return fail(res, 422, "Select between 1 and 50 orders");
  const orders = await Order.find({ _id: { $in: ids } });
  const ready = orders.filter(printable);
  const skipped = orders.filter((o) => !printable(o)).map((o) => o.order_number);
  if (!ready.length) return fail(res, 422, "None of the selected orders has a Shiprocket shipment");
  try {
    ok(res, { url: await doc.make(ready), count: ready.length, skipped });
  } catch (err) {
    srFail(res, err);
  }
});

// Couriers that can deliver this order, cheapest first
router.get("/:id/couriers", async (req, res) => {
  const order = await Order.findById(req.params.id);
  if (!order) return fail(res, 404, "Order not found");
  const blocked = shipBlock(order);
  if (blocked) return fail(res, 422, blocked);
  const { pkg, errors } = readPackage(req.query);
  if (Object.keys(errors).length) return fail(res, 422, "Check the package details", errors);
  try {
    const r = await shiprocket.serviceability({
      pincode: order.pincode,
      cod: order.payment_method === "cod",
      declaredValue: order.total,
      ...pkg,
    });
    ok(res, { pickup: { name: r.pickup.name, pincode: r.pickup.pincode, city: r.pickup.city }, couriers: r.couriers });
  } catch (err) {
    srFail(res, err);
  }
});

// Creates the Shiprocket order (once) and assigns an AWB with the chosen courier; the order becomes shipped
router.post("/:id/ship", async (req, res) => {
  const order = await Order.findById(req.params.id);
  if (!order) return fail(res, 404, "Order not found");
  const blocked = shipBlock(order);
  if (blocked) return fail(res, 422, blocked);
  const courierId = Number(req.body.courier_id);
  if (!Number.isInteger(courierId) || courierId <= 0) return fail(res, 422, "Choose a courier", { courier_id: "Choose a courier" });
  const { pkg, errors } = readPackage(req.body);
  if (Object.keys(errors).length) return fail(res, 422, "Check the package details", errors);
  if (order.shipment?.awb && order.shipment.provider !== "shiprocket")
    return fail(res, 422, "Remove the hand-entered AWB before booking through Shiprocket");

  try {
    // Re-check the courier and get its delivery estimate for this package
    const svc = await shiprocket.serviceability({ pincode: order.pincode, cod: order.payment_method === "cod", declaredValue: order.total, ...pkg });
    const courier = svc.couriers.find((c) => c.id === courierId);
    if (!courier) return fail(res, 422, "That courier no longer serves this pincode for this package. Check couriers again.");

    let s = order.shipment?.provider === "shiprocket" && order.shipment.sr_shipment_id ? order.shipment : null;
    if (!s) {
      // A retry after a cancelled Shiprocket order needs a new order id there
      const reference = order.shipment?.sr_reference ? `${order.order_number}-${Date.now().toString(36).toUpperCase()}` : undefined;
      const created = await shiprocket.createOrder(order, pkg, { reference });
      order.shipment = {
        provider: "shiprocket",
        sr_order_id: created.srOrderId,
        sr_shipment_id: created.shipmentId,
        sr_reference: created.reference,
        package: pkg,
      };
      await order.save();
      s = order.shipment;
    }

    const awb = await shiprocket.assignAwb(s.sr_shipment_id, courierId);
    order.shipment.awb = awb.awb;
    order.shipment.courier = awb.courierName || courier.name;
    order.shipment.courier_id = awb.courierId || courierId;
    order.shipment.etd = courier.etd || null;
    order.shipment.pickup_scheduled_at = awb.pickupScheduledAt;
    order.shipment.shipped_at = new Date();
    order.shipment.package = pkg;
    if (["new", "confirmed"].includes(order.status)) order.status = "shipped";
    await order.save();

    const { order: synced } = await shipping.syncTracking(order, { force: true });
    ok(res, synced, {}, `Shipment booked with ${order.shipment.courier}. AWB ${awb.awb}`);
  } catch (err) {
    req.log.warn({ err: err.message, order: order.order_number }, "Shiprocket booking failed");
    srFail(res, err);
  }
});

router.post("/:id/shipment/pickup", async (req, res) => {
  const order = await Order.findById(req.params.id);
  if (!order) return fail(res, 404, "Order not found");
  if (order.shipment?.provider !== "shiprocket" || !order.shipment.awb) return fail(res, 422, "Book a Shiprocket shipment first");
  try {
    const p = await shiprocket.requestPickup(order.shipment.sr_shipment_id);
    order.shipment.pickup_requested_at = new Date();
    if (p.scheduledAt) order.shipment.pickup_scheduled_at = p.scheduledAt;
    await order.save();
    ok(res, order, {}, p.scheduledAt ? `Pickup scheduled for ${p.scheduledAt}` : "Pickup requested");
  } catch (err) {
    srFail(res, err);
  }
});

const DOCS = {
  label: { name: "label", make: (orders) => shiprocket.label(orders.map((o) => o.shipment.sr_shipment_id)) },
  invoice: { name: "invoice", make: (orders) => shiprocket.invoice(orders.map((o) => o.shipment.sr_order_id)) },
  manifest: {
    name: "manifest",
    make: (orders) => shiprocket.manifest(orders.map((o) => ({ shipmentId: o.shipment.sr_shipment_id, srOrderId: o.shipment.sr_order_id }))),
  },
};
const printable = (o) => o.shipment?.provider === "shiprocket" && o.shipment.awb && o.status !== "cancelled";

// Shipping label, invoice or pickup manifest PDF for one booked order
router.post("/:id/shipment/print/:doc", async (req, res) => {
  const doc = DOCS[req.params.doc];
  if (!doc) return fail(res, 404, "Unknown document");
  const order = await Order.findById(req.params.id);
  if (!order) return fail(res, 404, "Order not found");
  if (!printable(order)) return fail(res, 422, "Book a Shiprocket shipment first");
  try {
    ok(res, { url: await doc.make([order]) });
  } catch (err) {
    srFail(res, err);
  }
});

// Cancels the Shiprocket order (freight goes back to the wallet) and clears the shipment; a shipped order returns to confirmed
router.post("/:id/shipment/cancel", async (req, res) => {
  const order = await Order.findById(req.params.id);
  if (!order) return fail(res, 404, "Order not found");
  if (order.shipment?.provider !== "shiprocket" || !order.shipment.sr_order_id) return fail(res, 422, "No Shiprocket shipment to cancel");
  if (order.status === "delivered") return fail(res, 422, "Delivered orders cannot be cancelled");
  try {
    await shiprocket.cancelOrder(order.shipment.sr_order_id);
  } catch (err) {
    return srFail(res, err);
  }
  logger.info({ order: order.order_number, awb: order.shipment.awb }, "Shiprocket shipment cancelled");
  // Keep the reference so the next booking uses a fresh Shiprocket order id
  order.shipment = { sr_reference: order.shipment.sr_reference };
  if (order.status === "shipped") order.status = "confirmed";
  await order.save();
  ok(res, order, {}, "Shiprocket shipment cancelled");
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
