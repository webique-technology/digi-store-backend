const router = require("express").Router();
const Order = require("../models/Order");
const logger = require("../config/logger");
const phonepe = require("../utils/phonepe");
const payments = require("../services/payments");
const audit = require("../services/paymentAudit");
const meta = require("../services/meta");
const rateLimit = require("../middleware/rateLimit");
const { optionalCustomer } = require("../middleware/auth");
const { ok, fail } = require("../utils/respond");

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

const statusLimiter = rateLimit({ name: "payment-status", windowMs: 60 * 1000, max: 60 });
// Generous for PhonePe's retries, but stops a flood of junk calls from filling the audit log
const webhookLimiter = rateLimit({ name: "phonepe-webhook", windowMs: 60 * 1000, max: 300 });
const ID = /^[A-Za-z0-9_-]{1,63}$/;
const str = (v) => (v == null ? null : String(v).slice(0, 200));

// The browser that placed the order proves it with the order access token; a signed-in customer can use their session
router.get("/phonepe/orders/:orderNumber", statusLimiter, optionalCustomer, async (req, res) => {
  const orderNumber = String(req.params.orderNumber);
  if (!/^DA[A-Z0-9]{6,40}$/.test(orderNumber)) return fail(res, 404, "Order not found");

  let order = await Order.findOne({ order_number: orderNumber, payment_method: "phonepe" }).select("+access_nonce");
  const owns = order && req.customer && (String(order.customer) === String(req.customer._id) || order.phone === req.customer.phone);
  if (!order || !(owns || payments.accessMatches(order, req.get("x-order-token")))) return fail(res, 404, "Order not found");

  if (order.payment_status === "pending") order = await payments.syncOrder(order, { source: "status_page" });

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
    items: meta.purchaseItems(order),
    transaction_id: order.payment_status === "paid" ? order.payment?.transaction_id || null : null,
    ...(resumable ? { redirect_url: last.redirect_url } : {}),
  });
});

// PhonePe server-to-server callback. The body only tells us which order to look at: the state always comes
// from the Order Status API, so a forged or replayed webhook cannot mark anything paid.
let lastVariant = null;
router.post("/phonepe/webhook", webhookLimiter, async (req, res) => {
  if (!phonepe.webhookConfigured) return fail(res, 503, "Webhook not configured");
  const auth = phonepe.verifyWebhook(req);
  if (!auth.ok) {
    // Kept without the body: an unverified payload is not evidence of anything
    audit.record({
      kind: "webhook",
      source: "webhook",
      event: "webhook.rejected",
      phonepe_event: str(req.body?.event),
      verified: false,
      ip: req.ip,
      note: `auth ${auth.mode || "none"}; key id ${str(req.get("x-phonepe-checksum-key-id")) || "-"}`,
    });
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
  const p = req.body?.payload || {};
  const merchantOrderId = String(p.merchantOrderId || p.originalMerchantOrderId || "");
  const merchantRefundId = String(p.merchantRefundId || "");
  res.status(200).json({ success: true });

  try {
    const order = ID.test(merchantOrderId)
      ? await Order.findOne({ "payment.attempts.merchant_order_id": merchantOrderId }).select("_id order_number customer refund")
      : null;
    // What PhonePe told us, stored as received. The order itself only changes after we ask PhonePe ourselves.
    await audit.record({
      kind: "webhook",
      source: "webhook",
      event: "webhook.received",
      phonepe_event: str(event),
      order: order?._id || null,
      order_number: order?.order_number || null,
      customer: order?.customer || null,
      state: str(p.state),
      amount_paise: Number.isFinite(Number(p.amount)) ? Number(p.amount) : null,
      merchant_order_id: str(merchantOrderId) || null,
      phonepe_order_id: str(p.orderId),
      transaction_id: str(p.paymentDetails?.[0]?.transactionId),
      merchant_refund_id: str(merchantRefundId) || null,
      refund_id: str(p.refundId),
      error_code: str(p.errorCode),
      verified: true,
      auth_variant: auth.variant || auth.mode,
      ip: req.ip,
      payload: req.body,
      note: order ? null : "No matching order",
    });
    if (!order) return logger.warn({ event, merchantOrderId }, "PhonePe webhook for unknown order");

    if (event.startsWith("checkout.order.")) await payments.syncOrder(order._id, { force: true, source: "webhook" });
    else if (event.startsWith("pg.refund.") && merchantRefundId && merchantRefundId === order.refund?.merchant_refund_id)
      await payments.syncRefund(order._id, { force: true, source: "webhook" });
    else logger.info({ event, merchantOrderId, merchantRefundId }, "PhonePe webhook recorded, no action");
  } catch (err) {
    logger.error({ err, event, merchantOrderId }, "PhonePe webhook processing failed");
  }
});

module.exports = router;
