const crypto = require("crypto");
const Order = require("../models/Order");
const Product = require("../models/Product");
const Coupon = require("../models/Coupon");
const logger = require("../config/logger");
const phonepe = require("../utils/phonepe");
const sms = require("./sms");

const EXPIRE_AFTER_S = 1200;
const MAX_ATTEMPTS = 5;
// Abandoned pay pages: PhonePe may still say PENDING with no payment attempt after expiry
const ABANDON_GRACE_MS = 15 * 60 * 1000;
const SYNC_MIN_GAP_MS = 3000;
const MIN_REUSE_MS = 2 * 60 * 1000;

const siteUrl = () => {
  const base = process.env.PUBLIC_SITE_URL || String(process.env.CLIENT_URL || "").split(",")[0].trim();
  return base.replace(/\/+$/, "");
};

const toPaise = (rupees) => Math.round(Number(rupees) * 100);

// Order access token: lets the browser that placed the order read its payment status without logging in.
// Derived, not stored, so an idempotent replay can hand the same token back.
const accessToken = (orderNumber, nonce) =>
  crypto.createHmac("sha256", process.env.JWT_SECRET).update(`order-access:${orderNumber}:${nonce}`).digest("base64url");

const accessMatches = (order, sent) => {
  if (!order?.access_nonce || typeof sent !== "string" || !sent) return false;
  const a = Buffer.from(accessToken(order.order_number, order.access_nonce));
  const b = Buffer.from(sent);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const releaseStock = async (order) => {
  for (const i of order.items) await Product.updateOne({ _id: i.product }, { $inc: { stock: i.qty } });
  if (order.coupon_code) await Coupon.updateOne({ code: order.coupon_code, used_count: { $gt: 0 } }, { $inc: { used_count: -1 } });
};

const retakeStock = async (order) => {
  for (const i of order.items) await Product.updateOne({ _id: i.product }, { $inc: { stock: -i.qty } });
  if (order.coupon_code) await Coupon.updateOne({ code: order.coupon_code }, { $inc: { used_count: 1 } });
};

const nextSyncDelay = (order) => {
  const age = Date.now() - new Date(order.created_at).getTime();
  if (age < 5 * 60 * 1000) return 30 * 1000;
  if (age < 30 * 60 * 1000) return 2 * 60 * 1000;
  if (age < 2 * 60 * 60 * 1000) return 10 * 60 * 1000;
  return 60 * 60 * 1000;
};

// Every transition is a conditional update on payment_status, so webhooks, the status page and the
// reconciler can all race on the same order and only one of them applies the change.
const markPaid = async (order, attemptId, status) => {
  const latest = (status.paymentDetails || []).find((d) => d.state === "COMPLETED") || {};
  const set = {
    payment_status: "paid",
    "payment.merchant_order_id": attemptId,
    "payment.transaction_id": latest.transactionId || null,
    "payment.mode": latest.paymentMode || null,
    "payment.amount_paise": Number(status.amount),
    "payment.paid_at": latest.timestamp ? new Date(Number(latest.timestamp)) : new Date(),
    "payment.error_code": null,
    "payment.next_sync_at": null,
  };

  const fromPending = await Order.findOneAndUpdate({ _id: order._id, payment_status: "pending" }, { $set: set }, { returnDocument: "after" });
  if (fromPending) {
    logger.info({ order: order.order_number, attemptId }, "PhonePe payment completed");
    sms.notifyOrder(order._id, "placed");
    return fromPending;
  }

  // Paid after we had already given up on it: the customer has paid, so bring the order back
  const revived = await Order.findOneAndUpdate(
    { _id: order._id, payment_status: { $in: ["failed", "expired"] } },
    { $set: { ...set, status: "new" } },
    { returnDocument: "after" }
  );
  if (revived) {
    await retakeStock(revived);
    sms.notifyOrder(order._id, "placed");
    logger.warn({ order: order.order_number, attemptId }, "PhonePe payment completed after the order was released; order restored");
    return revived;
  }
  return Order.findById(order._id);
};

const markReview = async (order, attemptId, code) => {
  logger.error({ order: order.order_number, attemptId, code }, "PhonePe payment needs review");
  return (
    (await Order.findOneAndUpdate(
      { _id: order._id, payment_status: { $in: ["pending", "failed", "expired"] } },
      { $set: { payment_status: "review", "payment.merchant_order_id": attemptId, "payment.error_code": code, "payment.next_sync_at": null } },
      { returnDocument: "after" }
    )) || Order.findById(order._id)
  );
};

const markUnpaid = async (order, outcome, errorCode) => {
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, payment_status: "pending" },
    { $set: { payment_status: outcome, status: "cancelled", "payment.error_code": errorCode || null, "payment.next_sync_at": null } },
    { returnDocument: "after" }
  );
  if (updated) {
    await releaseStock(updated);
    logger.info({ order: order.order_number, outcome, errorCode }, "PhonePe payment not completed; stock released");
    return updated;
  }
  return Order.findById(order._id);
};

const setAttempt = (orderId, merchantOrderId, fields) =>
  Order.updateOne(
    { _id: orderId, "payment.attempts.merchant_order_id": merchantOrderId },
    { $set: Object.fromEntries(Object.entries(fields).map(([k, v]) => [`payment.attempts.$.${k}`, v])) }
  );

// Asks PhonePe about every live attempt and applies the result. Never trusts webhook bodies or redirects.
const syncOrder = async (orderOrId, { force = false } = {}) => {
  const id = orderOrId._id || orderOrId;
  const now = new Date();
  const claimFilter = { _id: id, payment_status: "pending" };
  if (!force) claimFilter.$or = [{ "payment.last_synced_at": null }, { "payment.last_synced_at": { $lt: new Date(now - SYNC_MIN_GAP_MS) } }];
  const order = await Order.findOneAndUpdate(claimFilter, { $set: { "payment.last_synced_at": now } }, { returnDocument: "after" });
  if (!order) return Order.findById(id);

  const expected = toPaise(order.total);
  const attempts = order.payment?.attempts || [];
  let anyPending = false;
  let anyLive = false;
  let lastError = null;

  for (const a of attempts) {
    if (a.state === "FAILED" || a.state === "NOT_CREATED") continue;
    let status;
    try {
      status = await phonepe.getOrderStatus(a.merchant_order_id);
    } catch (err) {
      if (err.code === "INVALID_MERCHANT_ORDER_ID" || (err.status === 404 && !err.retryable)) {
        // Only safe to drop if we never got a pay page for it, so the customer cannot have paid
        if (!a.redirect_url && now - a.created_at > 60 * 1000) await setAttempt(order._id, a.merchant_order_id, { state: "NOT_CREATED" });
        else anyLive = true;
        continue;
      }
      logger.warn({ err, order: order.order_number, attempt: a.merchant_order_id }, "PhonePe status check failed");
      anyLive = true;
      continue;
    }

    if (status.state === "COMPLETED") {
      await setAttempt(order._id, a.merchant_order_id, { state: "COMPLETED" });
      if (Number(status.amount) !== expected) return markReview(order, a.merchant_order_id, "AMOUNT_MISMATCH");
      return markPaid(order, a.merchant_order_id, status);
    }
    if (status.state === "FAILED") {
      await setAttempt(order._id, a.merchant_order_id, { state: "FAILED" });
      lastError = status.errorCode || status.paymentDetails?.find((d) => d.errorCode)?.errorCode || "PAYMENT_FAILED";
      continue;
    }

    await setAttempt(order._id, a.merchant_order_id, { state: "PENDING" });
    const inFlight = (status.paymentDetails || []).some((d) => d.state === "PENDING");
    const expiredAt = a.expire_at ? a.expire_at.getTime() : a.created_at.getTime() + EXPIRE_AFTER_S * 1000;
    if (inFlight) anyPending = true;
    else if (now.getTime() < expiredAt + ABANDON_GRACE_MS) anyLive = true;
  }

  if (anyPending || anyLive) {
    await Order.updateOne({ _id: order._id, payment_status: "pending" }, { $set: { "payment.next_sync_at": new Date(Date.now() + nextSyncDelay(order)) } });
    return Order.findById(order._id);
  }
  if (!attempts.length && now - order.created_at < ABANDON_GRACE_MS) return order;
  return markUnpaid(order, lastError ? "failed" : "expired", lastError);
};

// Returns a pay page URL for a pending order: reuses a live one, otherwise opens a new PhonePe order.
const ensurePayPage = async (orderId) => {
  let order = await Order.findById(orderId);
  if (!order || order.payment_status !== "pending") return { order };

  const attempts = order.payment?.attempts || [];
  const last = attempts[attempts.length - 1];
  if (last?.state === "CREATING" && Date.now() - last.created_at < 30 * 1000) return { order, busy: true };
  if (last?.redirect_url && last.state === "PENDING" && last.expire_at && last.expire_at - Date.now() > MIN_REUSE_MS)
    return { order, redirectUrl: last.redirect_url };

  if (last && last.state !== "NOT_CREATED") {
    order = await syncOrder(order, { force: true });
    if (order.payment_status !== "pending") return { order };
  }
  const n = (order.payment?.attempts || []).length;
  if (n >= MAX_ATTEMPTS) return { order, error: "Too many payment attempts for this order. Please place a new order." };

  const merchantOrderId = `${order.order_number}_${n + 1}`;
  // Claim the attempt slot atomically so two concurrent requests cannot open two PhonePe orders
  const claimed = await Order.updateOne(
    { _id: order._id, payment_status: "pending", [`payment.attempts.${n}`]: { $exists: false } },
    { $push: { "payment.attempts": { merchant_order_id: merchantOrderId } }, $set: { "payment.next_sync_at": new Date(Date.now() + 60 * 1000) } }
  );
  if (!claimed.modifiedCount) return { order: await Order.findById(order._id), busy: true };

  try {
    const r = await phonepe.createPayment({
      merchantOrderId,
      amountPaise: toPaise(order.total),
      redirectUrl: `${siteUrl()}/payment/status?order=${encodeURIComponent(order.order_number)}`,
      expireAfter: EXPIRE_AFTER_S,
      metaInfo: { udf1: order.order_number },
    });
    if (!r.redirectUrl || !/^https:\/\//.test(r.redirectUrl)) throw new phonepe.PhonePeError("PhonePe returned no pay page URL");
    // PhonePe UAT has answered with a 48h expiry regardless of expireAfter; never hold stock longer than our own window
    const ours = Date.now() + EXPIRE_AFTER_S * 1000;
    const expireAt = new Date(Number(r.expireAt) ? Math.min(Number(r.expireAt), ours) : ours);
    await setAttempt(order._id, merchantOrderId, { phonepe_order_id: r.orderId || null, redirect_url: r.redirectUrl, expire_at: expireAt, state: "PENDING" });
    return { order: await Order.findById(order._id), redirectUrl: r.redirectUrl };
  } catch (err) {
    logger.error({ err, order: order.order_number, attempt: merchantOrderId }, "PhonePe create payment failed");
    // A definite rejection means PhonePe has no such order; a timeout is left for the reconciler to check
    if (!err.retryable && err.status) await setAttempt(order._id, merchantOrderId, { state: "NOT_CREATED" });
    return { order: await Order.findById(order._id), error: "Could not start the payment. Please try again." };
  }
};

const MAX_REFUND_ATTEMPTS = 3;
const refundIdFor = (orderNumber, n) => `${orderNumber}_R${n}`;
const isNotFound = (err) => !err.retryable && (err.status === 404 || /NOT_FOUND|INVALID_MERCHANT_REFUND_ID|NO_ENTRY/i.test(err.code || ""));

const applyRefundState = async (orderId, refundId, r) => {
  const state = ["PENDING", "COMPLETED", "FAILED"].includes(r.state) ? r.state : "PENDING";
  const set = { "refund.state": state, "refund.refund_id": r.refundId || null };
  if (state === "COMPLETED") set["refund.completed_at"] = r.timestamp ? new Date(Number(r.timestamp)) : new Date();
  if (state === "FAILED") set["refund.error_code"] = r.errorCode || r.detailedErrorCode || "REFUND_FAILED";
  // Never move a refund backwards, e.g. a late PENDING answer after COMPLETED
  const updated = await Order.findOneAndUpdate(
    { _id: orderId, "refund.merchant_refund_id": refundId, "refund.state": { $in: ["INITIATING", "PENDING", state] } },
    { $set: set },
    { returnDocument: "after" }
  );
  if (updated?.refund?.state === "COMPLETED") sms.notifyOrder(orderId, "refund_completed");
  return updated;
};

// Sends the refund currently recorded on the order. Only called while it is INITIATING.
const sendRefund = async (orderId) => {
  const order = await Order.findById(orderId);
  const rf = order?.refund;
  if (!rf || rf.state !== "INITIATING") return order;
  try {
    const r = await phonepe.initiateRefund({
      merchantRefundId: rf.merchant_refund_id,
      originalMerchantOrderId: order.payment.merchant_order_id,
      amountPaise: rf.amount_paise,
    });
    logger.info({ order: order.order_number, refund: rf.merchant_refund_id, state: r.state }, "PhonePe refund initiated");
    return (await applyRefundState(order._id, rf.merchant_refund_id, r)) || Order.findById(order._id);
  } catch (err) {
    logger.error({ err, order: order.order_number, refund: rf.merchant_refund_id }, "PhonePe refund request failed");
    // Timeouts stay INITIATING: the next sync asks PhonePe whether it got the refund before sending it again
    if (!err.retryable)
      await Order.updateOne(
        { _id: order._id, "refund.merchant_refund_id": rf.merchant_refund_id, "refund.state": "INITIATING" },
        { $set: { "refund.state": "FAILED", "refund.error_code": err.code || err.message } }
      );
    return Order.findById(order._id);
  }
};

const syncRefund = async (orderId, { force = false } = {}) => {
  const now = new Date();
  const filter = { _id: orderId, "refund.state": { $in: ["INITIATING", "PENDING"] } };
  if (!force) filter.$or = [{ "refund.last_synced_at": null }, { "refund.last_synced_at": { $lt: new Date(now - SYNC_MIN_GAP_MS) } }];
  const order = await Order.findOneAndUpdate(filter, { $set: { "refund.last_synced_at": now } }, { returnDocument: "after" });
  if (!order) return Order.findById(orderId);

  const id = order.refund.merchant_refund_id;
  try {
    const r = await phonepe.getRefundStatus(id);
    if (r.state === "COMPLETED") logger.info({ order: order.order_number, refund: id }, "PhonePe refund completed");
    return (await applyRefundState(order._id, id, r)) || Order.findById(order._id);
  } catch (err) {
    // PhonePe never received it, so sending the same refund id again cannot double-refund
    if (order.refund.state === "INITIATING" && isNotFound(err)) return sendRefund(order._id);
    logger.warn({ err, order: order.order_number, refund: id }, "PhonePe refund status check failed");
    return order;
  }
};

const refundError = (message, status = 422) => Object.assign(new Error(message), { status });

// Cancels a paid PhonePe order (if not already) and refunds the full amount paid. Safe to call repeatedly.
const cancelAndRefund = async (orderId, requestedBy) => {
  const order = await Order.findById(orderId);
  if (!order) throw refundError("Order not found", 404);
  if (order.payment_method !== "phonepe" || order.payment_status !== "paid") throw refundError("Only paid PhonePe orders can be refunded");
  if (order.refund?.state) return order.refund.state === "FAILED" ? order : syncRefund(order._id);
  if (!order.payment?.merchant_order_id || !(order.payment.amount_paise >= 100)) throw refundError("This order has no PhonePe payment to refund");

  const wasActive = order.status !== "cancelled";
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, status: order.status, payment_status: "paid", "refund.state": { $exists: false } },
    {
      $set: {
        status: "cancelled",
        refund: {
          merchant_refund_id: refundIdFor(order.order_number, 1),
          amount_paise: order.payment.amount_paise,
          state: "INITIATING",
          attempts: 1,
          requested_by: requestedBy || null,
          requested_at: new Date(),
        },
      },
    },
    { returnDocument: "after" }
  );
  if (!claimed) return Order.findById(order._id);
  if (wasActive) await releaseStock(claimed);
  sms.notifyOrder(claimed._id, "refund_initiated");
  return sendRefund(claimed._id);
};

// After PhonePe reports a refund FAILED, try again under a new refund id
const retryRefund = async (orderId) => {
  const order = await Order.findById(orderId);
  if (!order?.refund?.state) throw refundError("This order has no refund to retry");
  if (order.refund.state !== "FAILED") return syncRefund(order._id, { force: true });
  const n = (order.refund.attempts || 1) + 1;
  if (n > MAX_REFUND_ATTEMPTS) throw refundError("Refund failed several times. Please refund it from the PhonePe dashboard.");
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, "refund.state": "FAILED", "refund.attempts": order.refund.attempts },
    { $set: { "refund.merchant_refund_id": refundIdFor(order.order_number, n), "refund.state": "INITIATING", "refund.attempts": n, "refund.error_code": null, "refund.refund_id": null } },
    { returnDocument: "after" }
  );
  return claimed ? sendRefund(claimed._id) : Order.findById(order._id);
};

let timer = null;
const reconcile = async () => {
  const due = await Order.find({ payment_method: "phonepe", payment_status: "pending", "payment.next_sync_at": { $lte: new Date() } })
    .sort({ "payment.next_sync_at": 1 })
    .limit(25)
    .select("_id");
  // Pending orders whose pay page was never opened (no attempt) would otherwise hold stock forever
  const stale = await Order.find({
    payment_method: "phonepe",
    payment_status: "pending",
    "payment.attempts.0": { $exists: false },
    created_at: { $lt: new Date(Date.now() - ABANDON_GRACE_MS) },
  })
    .limit(25)
    .select("_id");
  const refunds = await Order.find({ "refund.state": { $in: ["INITIATING", "PENDING"] } }).limit(25).select("_id");
  for (const { _id } of refunds) {
    try {
      await syncRefund(_id);
    } catch (err) {
      logger.error({ err, order: String(_id) }, "PhonePe refund reconcile failed");
    }
  }
  for (const { _id } of [...due, ...stale]) {
    try {
      await syncOrder(_id);
    } catch (err) {
      logger.error({ err, order: String(_id) }, "PhonePe reconcile failed");
    }
  }
};

const startReconciler = () => {
  if (!phonepe.enabled || timer) return;
  timer = setInterval(() => reconcile().catch((err) => logger.error({ err }, "PhonePe reconcile run failed")), 60 * 1000);
  timer.unref();
};

module.exports = {
  accessToken,
  accessMatches,
  ensurePayPage,
  syncOrder,
  releaseStock,
  startReconciler,
  toPaise,
  siteUrl,
  cancelAndRefund,
  retryRefund,
  syncRefund,
};
