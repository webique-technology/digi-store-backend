const mongoose = require("mongoose");
const AdminEvent = require("../models/AdminEvent");
const logger = require("../config/logger");

const SECTIONS = {
  products: { model: "Product", noun: "product", group: "catalog" },
  categories: { model: "Category", noun: "category", group: "catalog" },
  coupons: { model: "Coupon", noun: "coupon", group: "catalog" },
  orders: { model: "Order", noun: "order", group: "orders" },
  "bulk-enquiries": { model: "BulkEnquiry", noun: "bulk enquiry", group: "orders" },
  banners: { model: "Banner", noun: "banner", group: "content" },
  videos: { model: "Video", noun: "video", group: "content" },
  blogs: { model: "Blog", noun: "blog post", group: "content" },
  messages: { model: "Message", noun: "message", group: "content" },
  subscribers: { model: "Subscriber", noun: "subscriber", group: "content" },
  settings: { model: "Setting", noun: "setting", group: "settings" },
};

// Never stored, even as a diff
const SECRET = /password|token|secret|nonce|idempotency|request_hash|otp/i;
// Noise, or audited elsewhere (payment and refund changes live in the payment audit)
const SKIP = new Set(["_id", "__v", "id", "created_at", "updated_at", "createdAt", "updatedAt", "payment", "refund", "payment_last_update"]);
const MAX_CHANGES = 25;
const MAX_TEXT = 120;

const isId = (s) => mongoose.isValidObjectId(s) && /^[a-f0-9]{24}$/i.test(s);

const shown = (v) => {
  if (v == null || v === "") return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") return v._bsontype === "ObjectId" || v instanceof mongoose.Types.ObjectId ? String(v) : "(changed)";
  if (typeof v === "string" && v.length > MAX_TEXT) return "(long text changed)";
  return v;
};

const flatten = (obj, prefix = "", out = {}, depth = 0) => {
  for (const [k, v] of Object.entries(obj || {})) {
    if (SKIP.has(k) && !prefix) continue;
    if (SECRET.test(k)) continue;
    const key = prefix ? `${prefix}.${k}` : k;
    const plain = v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof mongoose.Types.ObjectId);
    if (plain && depth < 1) flatten(v, key, out, depth + 1);
    else out[key] = v;
  }
  return out;
};

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const diff = (before, after) => {
  const a = flatten(before);
  const b = flatten(after);
  const changes = [];
  for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (same(a[field], b[field])) continue;
    changes.push({ field, from: shown(a[field]), to: shown(b[field]) });
    if (changes.length >= MAX_CHANGES) break;
  }
  return changes;
};

const labelOf = (doc) => (doc ? doc.order_number || doc.name || doc.title || doc.code || doc.email || doc.phone || doc.key || null : null);

const actionFor = (method, section, rest, changes) => {
  const s = SECTIONS[section];
  const [id, sub, sub2] = rest;
  if (section === "orders") {
    if (sub === "cancel-refund") return "Cancelled and refunded order";
    if (sub === "refund" && sub2 === "retry") return "Retried refund";
    if (sub === "shipment") return "Updated shipment";
    if (sub === "tracking") return "Refreshed tracking";
    if (method === "PATCH" && changes?.length === 1 && changes[0].field === "status") return "Changed order status";
  }
  if (section === "settings") return `Updated ${id || "settings"}`;
  if (id === "reorder") return `Reordered ${section}`;
  if (method === "DELETE") return `Deleted ${s.noun}`;
  if (method === "POST" && !id) return `Created ${s.noun}`;
  return `Updated ${s.noun}`;
};

const load = async (modelName, section, id) => {
  const Model = mongoose.models[modelName];
  if (!Model) return null;
  if (section === "settings") return id ? Model.findOne({ key: id }).lean() : null;
  return isId(id) ? Model.findById(id).lean() : null;
};

const record = (fields) =>
  AdminEvent.create(fields).catch((err) => logger.error({ err, action: fields.action }, "Admin audit write failed"));

const clientOf = (req) => ({ ip: req.ip || null, user_agent: String(req.get("user-agent") || "").slice(0, 200) || null });

// Mounted on /api/admin before the routers: snapshots the item before a change and diffs it after
const adminAudit = async (req, res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const [section, ...rest] = req.path.split("/").filter(Boolean);
  const cfg = SECTIONS[section];
  if (!cfg) return next();

  const id = rest[0];
  let before = null;
  try {
    before = await load(cfg.model, section, id);
  } catch {}

  let body = null;
  const json = res.json.bind(res);
  res.json = (b) => {
    body = b;
    return json(b);
  };

  res.on("finish", async () => {
    if (!req.admin || res.statusCode >= 400) return;
    try {
      const createdId = body?.data?.id || body?.data?._id;
      const targetId = isId(id) ? id : section === "settings" ? id : createdId ? String(createdId) : null;
      const after = req.method === "DELETE" ? null : await load(cfg.model, section, section === "settings" ? id : targetId);
      const changes = id === "reorder" || req.method === "DELETE" ? undefined : diff(before, after);
      const action = actionFor(req.method, section, rest, changes);
      record({
        kind: "change",
        group: cfg.group,
        section,
        action,
        admin: req.admin._id,
        admin_name: req.admin.name || req.admin.email || req.admin.phone,
        target_type: cfg.noun,
        target_id: targetId,
        target_label: labelOf(after || before),
        changes: changes?.length ? changes : undefined,
        method: req.method,
        path: req.originalUrl.split("?")[0].slice(0, 200),
        ...clientOf(req),
      });
    } catch (err) {
      logger.error({ err, path: req.originalUrl }, "Admin audit failed");
    }
  });
  next();
};

// Sign-ins, failed sign-ins, logouts and password changes
const recordAuth = (req, action, { admin = null, success = true, note = null } = {}) =>
  record({
    kind: "auth",
    group: "signins",
    section: "auth",
    action,
    admin: admin?._id || null,
    admin_name: admin ? admin.name || admin.email || admin.phone : null,
    success,
    note,
    method: req.method,
    path: req.originalUrl.split("?")[0],
    ...clientOf(req),
  });

module.exports = adminAudit;
module.exports.recordAuth = recordAuth;
module.exports.SECTIONS = SECTIONS;
