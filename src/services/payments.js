const crypto = require("crypto");
const Order = require("../models/Order");
const Product = require("../models/Product");
const Coupon = require("../models/Coupon");
const logger = require("../config/logger");
const phonepe = require("../utils/phonepe");
const audit = require("./paymentAudit");
const meta = require("./meta");
const orderAlert = require("./orderAlert");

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

// Not awaited: a slow answer from Meta must not hold up the payment
const trackPurchase = (order) => meta.purchase(order._id, `${siteUrl()}/payment/status`);

// Every transition is a conditional update on payment_status, so webhooks, the status page and the
// reconciler can all race on the same order and only one of them applies the change.
const markPaid = async (order, attemptId, status, source) => {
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

  const paidEvent = (event, note) =>
    audit.record(
      {
        order: order._id,
        event,
        source,
        state: "COMPLETED",
        amount_paise: Number(status.amount),
        merchant_order_id: attemptId,
        phonepe_order_id: status.orderId || null,
        transaction_id: latest.transactionId || null,
        note,
      },
      order
    );

  const fromPending = await Order.findOneAndUpdate({ _id: order._id, payment_status: "pending" }, { $set: set }, { returnDocument: "after" });
  if (fromPending) {
    logger.info({ order: order.order_number, attemptId, source }, "PhonePe payment completed");
    await paidEvent("payment.completed");
    trackPurchase(order);
    orderAlert.newOrder(fromPending, siteUrl());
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
    await paidEvent("payment.completed_late", "Paid after the order had been released; order restored and stock taken again");
    logger.warn({ order: order.order_number, attemptId }, "PhonePe payment completed after the order was released; order restored");
    trackPurchase(order);
    orderAlert.newOrder(revived, siteUrl());
    return revived;
  }
  return Order.findById(order._id);
};

const markReview = async (order, attemptId, code, status, source) => {
  logger.error({ order: order.order_number, attemptId, code }, "PhonePe payment needs review");
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, payment_status: { $in: ["pending", "failed", "expired"] } },
    { $set: { payment_status: "review", "payment.merchant_order_id": attemptId, "payment.error_code": code, "payment.next_sync_at": null } },
    { returnDocument: "after" }
  );
  if (!updated) return Order.findById(order._id);
  await audit.record(
    {
      order: order._id,
      event: "payment.review",
      source,
      state: status?.state || null,
      previous_state: order.payment_status,
      amount_paise: Number(status?.amount) || null,
      merchant_order_id: attemptId,
      phonepe_order_id: status?.orderId || null,
      error_code: code,
      note: code === "AMOUNT_MISMATCH" ? `Expected ${toPaise(order.total)} paise` : null,
    },
    order
  );
  return updated;
};

const markUnpaid = async (order, outcome, errorCode, source) => {
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, payment_status: "pending" },
    { $set: { payment_status: outcome, status: "cancelled", "payment.error_code": errorCode || null, "payment.next_sync_at": null } },
    { returnDocument: "after" }
  );
  if (updated) {
    await releaseStock(updated);
    logger.info({ order: order.order_number, outcome, errorCode }, "PhonePe payment not completed; stock released");
    await audit.record(
      { order: order._id, event: `payment.${outcome}`, source, state: outcome.toUpperCase(), previous_state: "pending", error_code: errorCode || null, note: "Order cancelled and stock released" },
      order
    );
    return updated;
  }
  return Order.findById(order._id);
};

const setAttempt = (orderId, merchantOrderId, fields) =>
  Order.updateOne(
    { _id: orderId, "payment.attempts.merchant_order_id": merchantOrderId },
    { $set: Object.fromEntries(Object.entries(fields).map(([k, v]) => [`payment.attempts.$.${k}`, v])) }
  );

// Updates an attempt's state and records it only when it actually changed
const changeAttempt = async (order, a, state, status, source, extra = {}) => {
  await setAttempt(order._id, a.merchant_order_id, { state, ...extra });
  if (a.state === state) return;
  await audit.record(
    {
      order: order._id,
      event: "payment.attempt_state",
      source,
      state,
      previous_state: a.state,
      amount_paise: status?.amount != null ? Number(status.amount) : null,
      merchant_order_id: a.merchant_order_id,
      phonepe_order_id: status?.orderId || a.phonepe_order_id || null,
      transaction_id: status?.paymentDetails?.[0]?.transactionId || null,
      error_code: status?.errorCode || status?.paymentDetails?.find((d) => d.errorCode)?.errorCode || null,
    },
    order
  );
};

// Asks PhonePe about every live attempt and applies the result. Never trusts webhook bodies or redirects.
const syncOrder = async (orderOrId, { force = false, source = "polling" } = {}) => {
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
        if (!a.redirect_url && now - a.created_at > 60 * 1000) await changeAttempt(order, a, "NOT_CREATED", null, source);
        else anyLive = true;
        continue;
      }
      logger.warn({ err, order: order.order_number, attempt: a.merchant_order_id }, "PhonePe status check failed");
      anyLive = true;
      continue;
    }

    if (status.state === "COMPLETED") {
      await changeAttempt(order, a, "COMPLETED", status, source);
      if (Number(status.amount) !== expected) return markReview(order, a.merchant_order_id, "AMOUNT_MISMATCH", status, source);
      return markPaid(order, a.merchant_order_id, status, source);
    }
    if (status.state === "FAILED") {
      await changeAttempt(order, a, "FAILED", status, source);
      lastError = status.errorCode || status.paymentDetails?.find((d) => d.errorCode)?.errorCode || "PAYMENT_FAILED";
      continue;
    }

    await changeAttempt(order, a, "PENDING", status, source);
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
  return markUnpaid(order, lastError ? "failed" : "expired", lastError, source);
};

// Returns a pay page URL for a pending order: reuses a live one, otherwise opens a new PhonePe order.
const ensurePayPage = async (orderId, { source = "checkout" } = {}) => {
  let order = await Order.findById(orderId);
  if (!order || order.payment_status !== "pending") return { order };

  const attempts = order.payment?.attempts || [];
  const last = attempts[attempts.length - 1];
  if (last?.state === "CREATING" && Date.now() - last.created_at < 30 * 1000) return { order, busy: true };
  if (last?.redirect_url && last.state === "PENDING" && last.expire_at && last.expire_at - Date.now() > MIN_REUSE_MS)
    return { order, redirectUrl: last.redirect_url };

  if (last && last.state !== "NOT_CREATED") {
    order = await syncOrder(order, { force: true, source });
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
    await audit.record(
      { order: order._id, event: "payment.created", source, state: r.state || "PENDING", amount_paise: toPaise(order.total), merchant_order_id: merchantOrderId, phonepe_order_id: r.orderId || null, note: `Pay page expires ${expireAt.toISOString()}` },
      order
    );
    return { order: await Order.findById(order._id), redirectUrl: r.redirectUrl };
  } catch (err) {
    logger.error({ err, order: order.order_number, attempt: merchantOrderId }, "PhonePe create payment failed");
    // A definite rejection means PhonePe has no such order; a timeout is left for the reconciler to check
    if (!err.retryable && err.status) await setAttempt(order._id, merchantOrderId, { state: "NOT_CREATED" });
    await audit.record(
      { order: order._id, event: "payment.create_failed", source, state: !err.retryable && err.status ? "NOT_CREATED" : "CREATING", amount_paise: toPaise(order.total), merchant_order_id: merchantOrderId, error_code: err.code || String(err.status || "") || err.message },
      order
    );
    return { order: await Order.findById(order._id), error: "Could not start the payment. Please try again." };
  }
};

const MAX_REFUND_ATTEMPTS = 3;
const refundIdFor = (orderNumber, n) => `${orderNumber}_R${n}`;
const isNotFound = (err) => !err.retryable && (err.status === 404 || /NOT_FOUND|INVALID_MERCHANT_REFUND_ID|NO_ENTRY/i.test(err.code || ""));

const applyRefundState = async (orderId, refundId, r, source) => {
  const state = ["PENDING", "COMPLETED", "FAILED"].includes(r.state) ? r.state : "PENDING";
  const set = { "refund.state": state, "refund.refund_id": r.refundId || null };
  if (state === "COMPLETED") set["refund.completed_at"] = r.timestamp ? new Date(Number(r.timestamp)) : new Date();
  if (state === "FAILED") set["refund.error_code"] = r.errorCode || r.detailedErrorCode || "REFUND_FAILED";
  // Never move a refund backwards, e.g. a late PENDING answer after COMPLETED
  const before = await Order.findOneAndUpdate(
    { _id: orderId, "refund.merchant_refund_id": refundId, "refund.state": { $in: ["INITIATING", "PENDING", state] } },
    { $set: set },
    { returnDocument: "before" }
  );
  if (!before) return null;
  const changed = before.refund.state !== state;
  // Only on the transition, so a repeated COMPLETED answer does not text the customer again
  if (changed)
    await audit.record(
      {
        order: orderId,
        event: `refund.${state.toLowerCase()}`,
        source,
        state,
        previous_state: before.refund.state,
        amount_paise: r.amount != null ? Number(r.amount) : before.refund.amount_paise,
        merchant_order_id: before.payment?.merchant_order_id || null,
        merchant_refund_id: refundId,
        refund_id: r.refundId || null,
        error_code: set["refund.error_code"] || null,
      },
      before
    );
  return Order.findById(orderId);
};

// Sends the refund currently recorded on the order. Only called while it is INITIATING.
const sendRefund = async (orderId, source) => {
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
    return (await applyRefundState(order._id, rf.merchant_refund_id, r, source)) || Order.findById(order._id);
  } catch (err) {
    logger.error({ err, order: order.order_number, refund: rf.merchant_refund_id }, "PhonePe refund request failed");
    await audit.record(
      {
        order: order._id,
        event: "refund.request_failed",
        source,
        state: !err.retryable ? "FAILED" : "INITIATING",
        previous_state: "INITIATING",
        amount_paise: rf.amount_paise,
        merchant_order_id: order.payment?.merchant_order_id || null,
        merchant_refund_id: rf.merchant_refund_id,
        error_code: err.code || String(err.status || "") || err.message,
        note: err.retryable ? "No answer from PhonePe; will check before resending" : null,
      },
      order
    );
    // Timeouts stay INITIATING: the next sync asks PhonePe whether it got the refund before sending it again
    if (!err.retryable)
      await Order.updateOne(
        { _id: order._id, "refund.merchant_refund_id": rf.merchant_refund_id, "refund.state": "INITIATING" },
        { $set: { "refund.state": "FAILED", "refund.error_code": err.code || err.message } }
      );
    return Order.findById(order._id);
  }
};

const syncRefund = async (orderId, { force = false, source = "polling" } = {}) => {
  const now = new Date();
  const filter = { _id: orderId, "refund.state": { $in: ["INITIATING", "PENDING"] } };
  if (!force) filter.$or = [{ "refund.last_synced_at": null }, { "refund.last_synced_at": { $lt: new Date(now - SYNC_MIN_GAP_MS) } }];
  const order = await Order.findOneAndUpdate(filter, { $set: { "refund.last_synced_at": now } }, { returnDocument: "after" });
  if (!order) return Order.findById(orderId);

  const id = order.refund.merchant_refund_id;
  try {
    const r = await phonepe.getRefundStatus(id);
    if (r.state === "COMPLETED") logger.info({ order: order.order_number, refund: id }, "PhonePe refund completed");
    return (await applyRefundState(order._id, id, r, source)) || Order.findById(order._id);
  } catch (err) {
    // PhonePe never received it, so sending the same refund id again cannot double-refund
    if (order.refund.state === "INITIATING" && isNotFound(err)) return sendRefund(order._id, source);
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
  if (order.refund?.state) return order.refund.state === "FAILED" ? order : syncRefund(order._id, { source: "admin" });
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
  await audit.record(
    {
      order: claimed._id,
      event: "refund.requested",
      source: "admin",
      actor: requestedBy || null,
      state: "INITIATING",
      amount_paise: claimed.refund.amount_paise,
      merchant_order_id: claimed.payment.merchant_order_id,
      merchant_refund_id: claimed.refund.merchant_refund_id,
      note: wasActive ? "Order cancelled and stock released" : "Order was already cancelled",
    },
    claimed
  );
  return sendRefund(claimed._id, "admin");
};

// After PhonePe reports a refund FAILED, try again under a new refund id
const retryRefund = async (orderId, requestedBy) => {
  const order = await Order.findById(orderId);
  if (!order?.refund?.state) throw refundError("This order has no refund to retry");
  if (order.refund.state !== "FAILED") return syncRefund(order._id, { force: true, source: "admin" });
  const n = (order.refund.attempts || 1) + 1;
  if (n > MAX_REFUND_ATTEMPTS) throw refundError("Refund failed several times. Please refund it from the PhonePe dashboard.");
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, "refund.state": "FAILED", "refund.attempts": order.refund.attempts },
    { $set: { "refund.merchant_refund_id": refundIdFor(order.order_number, n), "refund.state": "INITIATING", "refund.attempts": n, "refund.error_code": null, "refund.refund_id": null } },
    { returnDocument: "after" }
  );
  if (!claimed) return Order.findById(order._id);
  await audit.record(
    {
      order: claimed._id,
      event: "refund.retry",
      source: "admin",
      actor: requestedBy || null,
      state: "INITIATING",
      previous_state: "FAILED",
      amount_paise: claimed.refund.amount_paise,
      merchant_order_id: claimed.payment.merchant_order_id,
      merchant_refund_id: claimed.refund.merchant_refund_id,
      note: `Attempt ${n} after ${order.refund.merchant_refund_id} failed (${order.refund.error_code || "no code"})`,
    },
    claimed
  );
  return sendRefund(claimed._id, "admin");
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
