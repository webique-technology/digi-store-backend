const crypto = require("crypto");
const express = require("express");
const Order = require("../models/Order");
const logger = require("../config/logger");
const rateLimit = require("../middleware/rateLimit");
const shipping = require("../services/shipping");

const router = express.Router();
const token = process.env.SHIPROCKET_WEBHOOK_SECRET || "";
const limiter = rateLimit({ name: "shipping-webhook", windowMs: 60 * 1000, max: 300 });

const sameToken = (given) => {
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// Shiprocket status push. The body only says which AWB changed; tracking is re-read from the API.
// The URL must not contain "shiprocket", "kartrocket", "sr" or "kr" (Shiprocket rejects it).
router.post("/tracking-webhook", limiter, async (req, res) => {
  if (!token) return res.status(503).json({ success: false, message: "Webhook not configured" });
  if (!sameToken(req.get("x-api-key"))) {
    logger.warn({ ip: req.ip }, "Shipping webhook rejected: bad token");
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }
  res.json({ success: true });

  const awb = String(req.body?.awb || "").trim();
  if (!awb) return;
  try {
    const order = await Order.findOne({ "shipment.awb": awb, "shipment.provider": "shiprocket" });
    if (!order) return logger.info({ awb }, "Shipping webhook for unknown AWB");
    const { error } = await shipping.syncTracking(order, { force: true });
    if (error) logger.warn({ awb, order: order.order_number, error }, "Shipping webhook: tracking refresh failed");
    else logger.info({ awb, order: order.order_number, status: req.body?.current_status }, "Shipping webhook: tracking updated");
  } catch (err) {
    logger.error({ err, awb }, "Shipping webhook processing failed");
  }
});

module.exports = router;
