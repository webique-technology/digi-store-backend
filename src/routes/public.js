const crypto = require("crypto");
const router = require("express").Router();
const Banner = require("../models/Banner");
const Category = require("../models/Category");
const Product = require("../models/Product");
const Coupon = require("../models/Coupon");
const Order = require("../models/Order");
const Message = require("../models/Message");
const Subscriber = require("../models/Subscriber");
const { customerAuth } = require("../middleware/auth");
const rateLimit = require("../middleware/rateLimit");
const phonepe = require("../utils/phonepe");
const payments = require("../services/payments");
const meta = require("../services/meta");
const { getAnnouncement, getShipping } = require("../utils/settings");
const { ok, fail, paginate, pageMeta, escapeRegex } = require("../utils/respond");
const { round, unitPrice, effectivePrice, shippingFor, applyCoupon } = require("../utils/pricing");
const { hiddenCategoryIds, productCounts } = require("../utils/categories");

const CATEGORY_FIELDS = [
  { path: "category", select: "name slug" },
  { path: "subcategory", select: "name slug" },
];
const RELATED_LIMIT = 4;

const SORTS = {
  newest: { createdAt: -1 },
  price_asc: { ep: 1, title: 1 },
  price_desc: { ep: -1, title: 1 },
  name_asc: { title: 1 },
};

router.get("/banners", async (req, res) => {
  const now = new Date();
  const placement = req.query.placement ? String(req.query.placement) : null;
  const banners = await Banner.find({
    status: 1,
    ...(placement && Banner.inPlacement(placement)),
    $and: [
      { $or: [{ start_date: null }, { start_date: { $lte: now } }] },
      { $or: [{ end_date: null }, { end_date: { $gte: now } }] },
    ],
  }).sort({ sort_order: 1, createdAt: -1 });
  ok(res, banners);
});

// Active categories (a hidden parent hides its subcategories), sorted, with product counts
const visibleCategories = async () => {
  const hidden = await hiddenCategoryIds();
  const [categories, counts] = await Promise.all([
    Category.find({ _id: { $nin: hidden } }).sort({ sort_order: 1, name: 1 }),
    productCounts({ status: 1, category: { $nin: hidden }, subcategory: { $nin: hidden } }),
  ]);
  return { hidden, rows: categories.map((c) => ({ ...c.toJSON(), product_count: counts[c.id] || 0 })) };
};

router.get("/categories", async (req, res) => {
  const { rows } = await visibleCategories();
  ok(res, rows);
});

router.get("/categories/tree", async (req, res) => {
  const { rows } = await visibleCategories();
  const top = rows.filter((c) => !c.parent_id).map((c) => ({ ...c, children: [] }));
  const byId = Object.fromEntries(top.map((c) => [String(c.id), c]));
  rows.forEach((c) => c.parent_id && byId[String(c.parent_id)]?.children.push(c));
  ok(res, top);
});

router.get("/products", async (req, res) => {
  const { category, min, max, q, sort, bestseller, deal, in_stock } = req.query;
  const { page, limit, skip } = paginate(req.query);

  const hidden = await hiddenCategoryIds();
  const match = { status: 1, category: { $nin: hidden }, subcategory: { $nin: hidden } };
  let categoryMeta = null;
  if (category) {
    const cat = await Category.findOne({ slug: category, _id: { $nin: hidden } }).populate("parent", "name slug");
    if (!cat) return ok(res, [], pageMeta(0, page, limit));
    if (cat.parent) match.subcategory = cat._id;
    else match.category = cat._id;

    const children = cat.parent ? [] : await Category.find({ parent: cat._id, _id: { $nin: hidden } }).sort({ sort_order: 1, name: 1 });
    const counts = children.length ? await productCounts({ status: 1, category: cat._id }) : {};
    categoryMeta = {
      id: cat.id,
      name: cat.name,
      slug: cat.slug,
      description: cat.description,
      meta_title: cat.meta_title,
      meta_description: cat.meta_description,
      parent: cat.parent ? { name: cat.parent.name, slug: cat.parent.slug } : null,
      children: children.map((c) => ({ id: c.id, name: c.name, slug: c.slug, product_count: counts[c.id] || 0 })),
    };
  }
  if (q) match.title = { $regex: escapeRegex(q), $options: "i" };
  if (bestseller === "1") match.is_bestseller = 1;
  if (deal === "1") match.is_deal = 1;
  if (in_stock === "1") match.stock = { $gt: 0 };

  const priceMatch = {};
  if (min !== undefined && min !== "") priceMatch.$gte = Number(min);
  if (max !== undefined && max !== "") priceMatch.$lte = Number(max);

  const [result] = await Product.aggregate([
    { $match: match },
    { $addFields: { ep: { $ifNull: ["$sale_price", "$price"] } } },
    ...(Object.keys(priceMatch).length ? [{ $match: { ep: priceMatch } }] : []),
    { $sort: SORTS[sort] || { is_bestseller: -1, createdAt: -1 } },
    { $facet: { ids: [{ $skip: skip }, { $limit: limit }, { $project: { _id: 1 } }], total: [{ $count: "n" }] } },
  ]);

  const ids = result.ids.map((r) => String(r._id));
  const products = await Product.find({ _id: { $in: ids } }).populate(CATEGORY_FIELDS);
  products.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));

  ok(res, products, { ...pageMeta(result.total[0]?.n || 0, page, limit), category: categoryMeta });
});

router.get("/products/:slug", async (req, res) => {
  const product = await Product.findOne({ slug: req.params.slug, status: 1 }).populate(CATEGORY_FIELDS);
  if (!product) return fail(res, 404, "Product not found");
  product.images.sort((a, b) => b.is_primary - a.is_primary || a.sort_order - b.sort_order);
  ok(res, product);
});

// Same subcategory first, then the rest of the parent category
router.get("/products/:slug/related", async (req, res) => {
  const product = await Product.findOne({ slug: req.params.slug, status: 1 });
  if (!product) return fail(res, 404, "Product not found");
  const hidden = await hiddenCategoryIds();
  const base = { status: 1, category: { $nin: hidden }, subcategory: { $nin: hidden } };
  const related = [];
  const scopes = [product.subcategory && { subcategory: product.subcategory }, product.category && { category: product.category }];
  for (const scope of scopes.filter(Boolean)) {
    if (related.length >= RELATED_LIMIT) break;
    const exclude = [product._id, ...related.map((p) => p._id)];
    related.push(
      ...(await Product.find({ $and: [base, scope], _id: { $nin: exclude } })
        .sort({ is_bestseller: -1, createdAt: -1 })
        .limit(RELATED_LIMIT - related.length)
        .populate(CATEGORY_FIELDS))
    );
  }
  ok(res, related);
});

router.get("/coupons", async (req, res) => {
  const now = new Date();
  const list = await Coupon.find({
    status: 1,
    $or: [{ expires_at: null }, { expires_at: { $gt: now } }],
    $expr: { $or: [{ $not: ["$usage_limit"] }, { $lt: ["$used_count", "$usage_limit"] }] },
  })
    .sort({ min_order: 1 })
    .limit(10)
    .lean();
  ok(
    res,
    list.map((c) => ({
      code: c.code,
      type: c.type,
      value: c.value,
      min_order: c.min_order || 0,
      max_discount: c.max_discount || null,
      expires_at: c.expires_at || null,
    }))
  );
});

router.post("/coupons/validate", async (req, res) => {
  const { code, subtotal } = req.body;
  const coupon = code ? await Coupon.findOne({ code: String(code).toUpperCase().trim() }) : null;
  const result = applyCoupon(coupon, Number(subtotal) || 0);
  if (result.error) return fail(res, 422, result.error, { coupon: result.error });
  ok(res, { code: coupon.code, discount: result.discount, label: result.label });
});

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,64}$/;
const PAYMENT_METHODS = ["phonepe"];
const orderLimiter = rateLimit({ name: "orders", windowMs: 10 * 60 * 1000, max: 30 });

const newOrderNumber = () => "DA" + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString("hex").toUpperCase();

// Same key + different cart/address/method = a client bug or tampering, not a retry
const requestHash = (b, phone, qtyById, method) =>
  crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        items: Object.entries(qtyById).sort(([a], [b]) => a.localeCompare(b)),
        coupon: String(b.coupon_code || "").toUpperCase().trim(),
        method,
        phone,
        name: String(b.customer_name).trim(),
        email: String(b.email || ""),
        address: String(b.address).trim(),
        city: String(b.city).trim(),
        state: String(b.state).trim(),
        pincode: String(b.pincode),
      })
    )
    .digest("hex");

const orderResponse = async (res, order) => {
  const data = {
    order_number: order.order_number,
    subtotal: order.subtotal,
    discount: order.discount,
    coupon_code: order.coupon_code,
    shipping: order.shipping,
    total: order.total,
    payment_method: order.payment_method,
    payment_status: order.payment_status,
  };
  if (order.payment_method !== "phonepe") return ok(res, data);

  data.access_token = payments.accessToken(order.order_number, order.access_nonce);
  if (order.payment_status !== "pending") return ok(res, data);

  const r = await payments.ensurePayPage(order._id);
  data.payment_status = r.order?.payment_status || data.payment_status;
  if (r.redirectUrl) return ok(res, { ...data, redirect_url: r.redirectUrl });
  if (r.busy) return fail(res, 409, "Your payment is being set up. Please wait a moment.", { ...data, retry: true });
  if (r.error) return fail(res, 502, r.error, data);
  ok(res, data);
};

router.post("/orders", orderLimiter, customerAuth, async (req, res) => {
  const b = req.body;
  const errors = {};
  for (const f of ["customer_name", "address", "city", "state"]) if (!String(b[f] || "").trim()) errors[f] = "Required";
  const phone = String(b.phone || "").replace(/\D/g, "").slice(-10);
  if (phone.length !== 10) errors.phone = "Enter a valid 10-digit mobile number";
  if (!/^\d{6}$/.test(String(b.pincode || ""))) errors.pincode = "Enter a valid 6-digit pincode";
  if (!Array.isArray(b.items) || !b.items.length) errors.items = "Your cart is empty";
  const method = b.payment_method || "phonepe";
  if (!PAYMENT_METHODS.includes(method)) errors.payment_method = "This payment method is not available";
  if (Object.keys(errors).length) return fail(res, 422, "Please check the form", errors);
  if (method === "phonepe" && !phonepe.enabled) return fail(res, 503, "Online payment is not available right now");

  const key = req.get("idempotency-key");
  if (method === "phonepe" && !key) return fail(res, 422, "Missing Idempotency-Key header");
  if (key && !IDEMPOTENCY_KEY.test(key)) return fail(res, 422, "Invalid Idempotency-Key header");

  // Tell the client exactly which cart lines are gone so it can drop them
  const unavailable = (ids) => fail(res, 422, "Some items in your cart are no longer available", { items: "Some items are no longer available", unavailable: ids });

  const qtyById = {};
  const badIds = b.items.map((it) => String(it?.id)).filter((id) => !/^[a-f0-9]{24}$/i.test(id));
  if (badIds.length) return unavailable([...new Set(badIds)]);
  for (const it of b.items) qtyById[it.id] = (qtyById[it.id] || 0) + Math.max(1, parseInt(it.qty) || 1);
  const hash = requestHash(b, phone, qtyById, method);

  const replay = async () => {
    const existing = await Order.findOne({ idempotency_key: key }).select("+request_hash +access_nonce");
    if (!existing) return false;
    if (existing.request_hash !== hash) fail(res, 409, "This checkout was already submitted with different details. Please reload the page.");
    else await orderResponse(res, existing);
    return true;
  };
  if (key && (await replay())) return;

  const products = await Product.find({ _id: { $in: Object.keys(qtyById) }, status: 1 });
  if (products.length !== Object.keys(qtyById).length) {
    const found = new Set(products.map((p) => p.id));
    return unavailable(Object.keys(qtyById).filter((id) => !found.has(id)));
  }

  const items = [];
  for (const p of products) {
    const qty = qtyById[p.id];
    if (qty > 50) return fail(res, 422, `Max 50 units of ${p.title}`, { items: `Max 50 units of ${p.title}` });
    if (qty > p.stock) return fail(res, 409, `Only ${p.stock} left of ${p.title}`);
    const price = effectivePrice(p);
    const unit = unitPrice(price, qty);
    items.push({ product: p._id, title: p.title, image_path: p.primary_image, price, unit_price: unit, qty, line_total: round(unit * qty) });
  }

  const subtotal = round(items.reduce((s, i) => s + i.line_total, 0));
  let discount = 0;
  let coupon = null;
  if (b.coupon_code) {
    coupon = await Coupon.findOne({ code: String(b.coupon_code).toUpperCase().trim() });
    const result = applyCoupon(coupon, subtotal);
    if (result.error) return fail(res, 422, result.error, { coupon: result.error });
    discount = result.discount;
  }
  const shipping = shippingFor(subtotal, await getShipping());
  const total = round(subtotal - discount + shipping);
  if (method === "phonepe" && payments.toPaise(total) < 100) return fail(res, 422, "Online payment needs an order total of at least ₹1");

  // Reserve stock; undo already-reserved lines if one fails (someone else bought it first)
  const reserved = [];
  for (const i of items) {
    const r = await Product.updateOne({ _id: i.product, stock: { $gte: i.qty } }, { $inc: { stock: -i.qty } });
    if (!r.modifiedCount) {
      for (const x of reserved) await Product.updateOne({ _id: x.product }, { $inc: { stock: x.qty } });
      return fail(res, 409, `${i.title} just went out of stock`);
    }
    reserved.push(i);
  }
  if (coupon) await Coupon.updateOne({ _id: coupon._id }, { $inc: { used_count: 1 } });

  let order;
  try {
    order = await Order.create({
      order_number: newOrderNumber(),
      customer: req.customer._id,
      customer_name: b.customer_name.trim(),
      phone,
      email: b.email || "",
      address: b.address.trim(),
      city: b.city.trim(),
      state: b.state.trim(),
      pincode: b.pincode,
      notes: b.notes || "",
      items,
      subtotal,
      discount,
      coupon_code: coupon ? coupon.code : null,
      shipping,
      total,
      payment_method: method,
      payment_status: method === "phonepe" ? "pending" : "unpaid",
      ...(key ? { idempotency_key: key, request_hash: hash } : {}),
      ...(meta.enabled ? { meta_client: meta.clientOf(req) } : {}),
      ...(method === "phonepe" ? { access_nonce: crypto.randomBytes(16).toString("hex") } : {}),
    });
  } catch (err) {
    // A concurrent duplicate submit won the race: give back what this one reserved and answer like it
    if (err.code === 11000 && key && err.keyPattern?.idempotency_key) {
      await payments.releaseStock({ items, coupon_code: coupon?.code });
      if (await replay()) return;
    }
    throw err;
  }

  await orderResponse(res, method === "phonepe" ? await Order.findById(order._id).select("+access_nonce") : order);
});

router.post("/contact", async (req, res) => {
  const name = String(req.body.name || "").trim();
  const phone = String(req.body.phone || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const message = String(req.body.message || "").trim();
  const errors = {};
  if (!name) errors.name = "Enter your name.";
  else if (name.length > 100) errors.name = "Name is too long.";
  if (!message) errors.message = "Tell us how we can help.";
  else if (message.length > 2000) errors.message = "Message must be under 2000 characters.";
  if (!phone && !email) errors.contact = "Enter a phone number or email address so we can reply.";
  if (email && (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) errors.email = "Enter a valid email address.";
  if (phone && !/^\+?[\d\s()-]{7,20}$/.test(phone)) errors.phone = "Enter a valid phone number.";
  if (Object.keys(errors).length) return fail(res, 422, "Please check the form", errors);

  await Message.create({ name, phone, email, message });
  ok(res, null, {}, "Thanks! We will get back to you soon.");
});

router.get("/settings/shipping", async (req, res) => {
  ok(res, await getShipping());
});

router.get("/settings/announcement", async (req, res) => {
  ok(res, await getAnnouncement());
});

router.post("/newsletter", async (req, res) => {
  const email = String(req.body.email || "").toLowerCase().trim();
  if (email.length > 254 || !/^[a-z0-9_][a-z0-9._%+'-]*@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(email)) return fail(res, 422, "Enter a valid email", { email: "Enter a valid email" });
  await Subscriber.updateOne({ email }, { email }, { upsert: true });
  ok(res, null, {}, "Subscribed!");
});

module.exports = router;
