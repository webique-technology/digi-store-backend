const router = require("express").Router();
const Banner = require("../models/Banner");
const Category = require("../models/Category");
const Product = require("../models/Product");
const Coupon = require("../models/Coupon");
const Order = require("../models/Order");
const Message = require("../models/Message");
const Subscriber = require("../models/Subscriber");
const { optionalCustomer } = require("../middleware/auth");
const { ok, fail, paginate, pageMeta, escapeRegex } = require("../utils/respond");
const { round, unitPrice, effectivePrice, shippingFor, applyCoupon } = require("../utils/pricing");

const SORTS = {
  newest: { createdAt: -1 },
  price_asc: { ep: 1, title: 1 },
  price_desc: { ep: -1, title: 1 },
  name_asc: { title: 1 },
};

router.get("/banners", async (req, res) => {
  const now = new Date();
  const banners = await Banner.find({
    status: 1,
    $and: [
      { $or: [{ start_date: null }, { start_date: { $lte: now } }] },
      { $or: [{ end_date: null }, { end_date: { $gte: now } }] },
    ],
  }).sort({ sort_order: 1, createdAt: -1 });
  ok(res, banners);
});

router.get("/categories", async (req, res) => {
  const [categories, counts] = await Promise.all([
    Category.find({ status: 1 }).sort({ name: 1 }),
    Product.aggregate([{ $match: { status: 1 } }, { $group: { _id: "$category", n: { $sum: 1 } } }]),
  ]);
  const countMap = Object.fromEntries(counts.map((c) => [String(c._id), c.n]));
  ok(res, categories.map((c) => ({ ...c.toJSON(), product_count: countMap[c.id] || 0 })));
});

router.get("/products", async (req, res) => {
  const { category, min, max, q, sort, bestseller, in_stock } = req.query;
  const { page, limit, skip } = paginate(req.query);

  const match = { status: 1 };
  if (category) {
    const cat = await Category.findOne({ slug: category });
    if (!cat) return ok(res, [], pageMeta(0, page, limit));
    match.category = cat._id;
  }
  if (q) match.title = { $regex: escapeRegex(q), $options: "i" };
  if (bestseller === "1") match.is_bestseller = 1;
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
  const products = await Product.find({ _id: { $in: ids } }).populate("category", "name slug");
  products.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));

  ok(res, products, pageMeta(result.total[0]?.n || 0, page, limit));
});

router.get("/products/:slug", async (req, res) => {
  const product = await Product.findOne({ slug: req.params.slug, status: 1 }).populate("category", "name slug");
  if (!product) return fail(res, 404, "Product not found");
  product.images.sort((a, b) => b.is_primary - a.is_primary || a.sort_order - b.sort_order);
  ok(res, product);
});

router.get("/products/:slug/related", async (req, res) => {
  const product = await Product.findOne({ slug: req.params.slug, status: 1 });
  if (!product) return fail(res, 404, "Product not found");
  const related = await Product.find({ category: product.category, status: 1, _id: { $ne: product._id } })
    .sort({ is_bestseller: -1, createdAt: -1 })
    .limit(4)
    .populate("category", "name slug");
  ok(res, related);
});

router.post("/coupons/validate", async (req, res) => {
  const { code, subtotal } = req.body;
  const coupon = code ? await Coupon.findOne({ code: String(code).toUpperCase().trim() }) : null;
  const result = applyCoupon(coupon, Number(subtotal) || 0);
  if (result.error) return fail(res, 422, result.error, { coupon: result.error });
  ok(res, { code: coupon.code, discount: result.discount, label: result.label });
});

router.post("/orders", optionalCustomer, async (req, res) => {
  const b = req.body;
  const errors = {};
  for (const f of ["customer_name", "address", "city", "state"]) if (!String(b[f] || "").trim()) errors[f] = "Required";
  const phone = String(b.phone || "").replace(/\D/g, "").slice(-10);
  if (phone.length !== 10) errors.phone = "Enter a valid 10-digit mobile number";
  if (!/^\d{6}$/.test(String(b.pincode || ""))) errors.pincode = "Enter a valid 6-digit pincode";
  if (!Array.isArray(b.items) || !b.items.length) errors.items = "Your cart is empty";
  if (Object.keys(errors).length) return fail(res, 422, "Please check the form", errors);

  const qtyById = {};
  for (const it of b.items) qtyById[it.id] = (qtyById[it.id] || 0) + Math.max(1, parseInt(it.qty) || 1);

  const products = await Product.find({ _id: { $in: Object.keys(qtyById) }, status: 1 });
  if (products.length !== Object.keys(qtyById).length)
    return fail(res, 422, "Some items are no longer available", { items: "Some items are no longer available" });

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
  const shipping = shippingFor(subtotal);
  const total = round(subtotal - discount + shipping);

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

  const order = await Order.create({
    order_number: "DA" + Date.now().toString(36).toUpperCase(),
    customer: req.customer?._id || null,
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
  });

  ok(res, { order_number: order.order_number, subtotal, discount, coupon_code: order.coupon_code, shipping, total });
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

router.post("/newsletter", async (req, res) => {
  const email = String(req.body.email || "").toLowerCase().trim();
  if (email.length > 254 || !/^[a-z0-9_][a-z0-9._%+'-]*@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(email)) return fail(res, 422, "Enter a valid email", { email: "Enter a valid email" });
  await Subscriber.updateOne({ email }, { email }, { upsert: true });
  ok(res, null, {}, "Subscribed!");
});

module.exports = router;
