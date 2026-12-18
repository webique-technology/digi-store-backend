const router = require("express").Router();
const mongoose = require("mongoose");
const auth = require("../middleware/auth");
const Admin = require("../models/Admin");
const Order = require("../models/Order");
const PaymentEvent = require("../models/PaymentEvent");
const AdminEvent = require("../models/AdminEvent");
const { ok, fail, paginate, pageMeta, escapeRegex } = require("../utils/respond");

router.use(auth);

const RANGES = { today: 0, "7d": 7, "30d": 30, "90d": 90 };
const since = (range) => {
  if (!(range in RANGES)) return null;
  const d = new Date();
  if (range === "today") d.setHours(0, 0, 0, 0);
  else d.setDate(d.getDate() - RANGES[range]);
  return d;
};

const PAY_TYPES = {
  payments: { kind: "internal", event: /^payment\./ },
  refunds: { kind: "internal", event: /^refund\./ },
  webhooks: { kind: "webhook" },
};
const PAY_SOURCES = ["webhook", "polling", "status_page", "checkout", "admin"];
const PAY_EVENTS = new Set([
  "payment.created", "payment.create_failed", "payment.attempt_state", "payment.completed", "payment.completed_late",
  "payment.failed", "payment.expired", "payment.review", "refund.requested", "refund.request_failed", "refund.retry",
  "refund.pending", "refund.completed", "refund.failed", "webhook.received", "webhook.rejected",
]);

// Orders that need someone to act, by flag
const FLAG_ORDERS = {
  refund_failed: { "refund.state": "FAILED" },
  review: { payment_status: "review" },
  unrefunded: { payment_method: "phonepe", payment_status: "paid", status: "cancelled", "refund.state": { $exists: false } },
};

const payFilter = async (q, { withType = true } = {}) => {
  const f = {};
  const from = since(q.range || "7d");
  if (from) f.created_at = { $gte: from };
  if (withType && PAY_TYPES[q.type]) Object.assign(f, PAY_TYPES[q.type]);
  if (PAY_SOURCES.includes(q.source)) f.source = q.source;
  if (PAY_EVENTS.has(q.event)) f.event = q.event;
  if (FLAG_ORDERS[q.flag]) {
    const ids = await Order.find(FLAG_ORDERS[q.flag]).select("_id").limit(500).lean();
    f.order = { $in: ids.map((o) => o._id) };
    delete f.created_at;
  } else if (q.flag === "webhook_rejected") f.event = "webhook.rejected";
  const term = String(q.q || "").trim().slice(0, 64);
  if (term) {
    const rx = new RegExp(`^${escapeRegex(term)}`, "i");
    f.$or = ["order_number", "merchant_order_id", "phonepe_order_id", "transaction_id", "merchant_refund_id", "refund_id"].map((k) => ({ [k]: rx }));
  }
  return f;
};

const PAY_FIELDS =
  "kind source event order order_number customer actor state previous_state amount_paise merchant_order_id phonepe_order_id transaction_id merchant_refund_id refund_id error_code note phonepe_event verified auth_variant ip payload created_at";

router.get("/payments", async (req, res) => {
  const { page, limit, skip } = paginate(req.query, 50);
  const filter = await payFilter(req.query);
  const base = await payFilter(req.query, { withType: false });
  const weekAgo = since("7d");
  const [rows, total, all, payments, refunds, webhooks, refund_failed, review, unrefunded, webhook_rejected] = await Promise.all([
    PaymentEvent.find(filter).sort({ created_at: -1 }).skip(skip).limit(limit).select(PAY_FIELDS),
    PaymentEvent.countDocuments(filter),
    PaymentEvent.countDocuments(base),
    PaymentEvent.countDocuments({ ...base, ...PAY_TYPES.payments }),
    PaymentEvent.countDocuments({ ...base, ...PAY_TYPES.refunds }),
    PaymentEvent.countDocuments({ ...base, ...PAY_TYPES.webhooks }),
    Order.countDocuments(FLAG_ORDERS.refund_failed),
    Order.countDocuments(FLAG_ORDERS.review),
    Order.countDocuments(FLAG_ORDERS.unrefunded),
    PaymentEvent.countDocuments({ event: "webhook.rejected", created_at: { $gte: weekAgo } }),
  ]);
  ok(res, rows, {
    ...pageMeta(total, page, limit),
    counts: { all, payments, refunds, webhooks },
    flags: { refund_failed, review, unrefunded, webhook_rejected },
  });
});

const GROUPS = ["orders", "catalog", "content", "settings", "signins"];

const activityFilter = (q) => {
  const f = {};
  if (mongoose.isValidObjectId(q.target)) return { target_id: String(q.target) };
  const from = since(q.range || "7d");
  if (from) f.created_at = { $gte: from };
  if (GROUPS.includes(q.group)) f.group = q.group;
  if (mongoose.isValidObjectId(q.admin)) f.admin = q.admin;
  const term = String(q.q || "").trim().slice(0, 64);
  if (term) {
    const rx = new RegExp(escapeRegex(term), "i");
    f.$or = [{ target_label: rx }, { target_id: term }, { action: rx }, { admin_name: rx }];
  }
  return f;
};

router.get("/activity", async (req, res) => {
  const { page, limit, skip } = paginate(req.query, 100);
  const filter = activityFilter(req.query);
  const [rows, total, admins] = await Promise.all([
    AdminEvent.find(filter).sort({ created_at: -1 }).skip(skip).limit(limit),
    AdminEvent.countDocuments(filter),
    Admin.find().select("name email phone").sort({ name: 1 }).lean(),
  ]);
  ok(res, rows, { ...pageMeta(total, page, limit), admins: admins.map((a) => ({ id: String(a._id), name: a.name || a.email || a.phone })) });
});

// Spreadsheet apps run cells starting with these as formulas
const cell = (v) => {
  let s = v == null ? "" : v instanceof Date ? v.toISOString() : typeof v === "object" ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const sendCsv = (res, name, header, rows) => {
  const stamp = new Date().toISOString().slice(0, 10);
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="${name}-${stamp}.csv"`);
  res.send("﻿" + [header.join(","), ...rows.map((r) => r.map(cell).join(","))].join("\r\n"));
};

const EXPORT_MAX = 5000;

router.get("/payments.csv", async (req, res) => {
  const rows = await PaymentEvent.find(await payFilter(req.query)).sort({ created_at: -1 }).limit(EXPORT_MAX).select(PAY_FIELDS).lean();
  sendCsv(
    res,
    "payment-audit",
    ["time", "order", "event", "phonepe_event", "source", "admin", "from_state", "to_state", "amount_inr", "merchant_order_id", "phonepe_order_id", "transaction_id", "merchant_refund_id", "refund_id", "error_code", "verified", "ip", "note"],
    rows.map((e) => [
      e.created_at, e.order_number, e.event, e.phonepe_event, e.source, e.actor, e.previous_state, e.state,
      e.amount_paise != null ? (e.amount_paise / 100).toFixed(2) : "", e.merchant_order_id, e.phonepe_order_id, e.transaction_id,
      e.merchant_refund_id, e.refund_id, e.error_code, e.verified, e.ip, e.note,
    ])
  );
});

router.get("/activity.csv", async (req, res) => {
  const rows = await AdminEvent.find(activityFilter(req.query)).sort({ created_at: -1 }).limit(EXPORT_MAX).lean();
  sendCsv(
    res,
    "admin-activity",
    ["time", "admin", "section", "action", "item", "item_id", "changes", "success", "note", "ip", "user_agent"],
    rows.map((e) => [
      e.created_at, e.admin_name, e.group, e.action, e.target_label, e.target_id,
      (e.changes || []).map((c) => `${c.field}: ${c.from ?? "-"} -> ${c.to ?? "-"}`).join("; "),
      e.success, e.note, e.ip, e.user_agent,
    ])
  );
});

router.use((req, res) => fail(res, 404, "Not found"));

module.exports = router;
