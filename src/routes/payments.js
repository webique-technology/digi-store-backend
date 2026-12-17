const router = require("express").Router();
const Order = require("../models/Order");
const logger = require("../config/logger");
const phonepe = require("../utils/phonepe");
const payments = require("../services/payments");
const rateLimit = require("../middleware/rateLimit");
const { optionalCustomer } = require("../middleware/auth");
const { ok, fail } = require("../utils/respond");

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

const statusLimiter = rateLimit({ name: "payment-status", windowMs: 60 * 1000, max: 60 });

// The browser that placed the order proves it with the order access token; a signed-in customer can use their session
router.get("/phonepe/orders/:orderNumber", statusLimiter, optionalCustomer, async (req, res) => {
  const orderNumber = String(req.params.orderNumber);
  if (!/^DA[A-Z0-9]{6,40}$/.test(orderNumber)) return fail(res, 404, "Order not found");

  let order = await Order.findOne({ order_number: orderNumber, payment_method: "phonepe" }).select("+access_nonce");
  const owns = order && req.customer && (String(order.customer) === String(req.customer._id) || order.phone === req.customer.phone);
  if (!order || !(owns || payments.accessMatches(order, req.get("x-order-token")))) return fail(res, 404, "Order not found");

  if (order.payment_status === "pending") order = await payments.syncOrder(order);

  const attempts = order.payment?.attempts || [];
  const last = attempts[attempts.length - 1];
  const resumable = order.payment_status === "pending" && last?.state === "PENDING" && last.redirect_url && last.expire_at > new Date();

  ok(res, {
    order_number: order.order_number,
    payment_status: order.payment_status,
    status: order.status,
    name: order.customer_name,
    phone: order.phone,
    total: order.total,
    transaction_id: order.payment_status === "paid" ? order.payment?.transaction_id || null : null,
    ...(resumable ? { redirect_url: last.redirect_url } : {}),
  });
});

// PhonePe server-to-server callback. The body only tells us which order to look at: the state always comes
// from the Order Status API, so a forged or replayed webhook cannot mark anything paid.
let lastVariant = null;
router.post("/phonepe/webhook", async (req, res) => {
  if (!phonepe.webhookConfigured) return fail(res, 503, "Webhook not configured");
  const auth = phonepe.verifyWebhook(req);
  if (!auth.ok) {
    // Header facts only, never the signature or secret, to debug a format mismatch
    logger.warn(
      {
        ip: req.ip,
        mode: auth.mode,
        hasRawBody: Boolean(req.rawBody),
        contentType: req.get("content-type"),
        keyId: req.get("x-phonepe-checksum-key-id") || null,
        signatureLength: (req.get("x-phonepe-checksum-signature") || req.get("phonepe-checksum-signature") || "").length,
        hasAuthorization: Boolean(req.get("authorization")),
      },
      "PhonePe webhook rejected: bad signature"
    );
    return fail(res, 401, "Unauthorized");
  }
  if (auth.variant && auth.variant !== lastVariant) {
    lastVariant = auth.variant;
    logger.info({ variant: auth.variant }, "PhonePe webhook signature verified");
  }

  const event = String(req.body?.event || "");
  const merchantOrderId = String(req.body?.payload?.merchantOrderId || req.body?.payload?.originalMerchantOrderId || "");
  res.status(200).json({ success: true });

  if (!event.startsWith("checkout.order.")) {
    logger.info({ event, merchantOrderId }, "PhonePe webhook received");
    return;
  }
  if (!/^[A-Za-z0-9_-]{1,63}$/.test(merchantOrderId)) return;

  try {
    const order = await Order.findOne({ "payment.attempts.merchant_order_id": merchantOrderId }).select("_id order_number");
    if (!order) return logger.warn({ event, merchantOrderId }, "PhonePe webhook for unknown order");
    await payments.syncOrder(order._id, { force: true });
  } catch (err) {
    logger.error({ err, event, merchantOrderId }, "PhonePe webhook processing failed");
  }
});

module.exports = router;
