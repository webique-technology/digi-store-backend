const router = require("express").Router();
const rateLimit = require("../middleware/rateLimit");
const BulkEnquiry = require("../models/BulkEnquiry");
const Product = require("../models/Product");
const { ok, fail } = require("../utils/respond");
const { normalizePhone } = require("../utils/session");

const MAX_QTY = 100000;

router.post("/", rateLimit({ name: "bulk-enquiry", windowMs: 15 * 60 * 1000, max: 6 }), async (req, res) => {
  const b = req.body;
  const str = (k) => String(b[k] ?? "").trim();
  const name = str("name");
  const business_name = str("business_name");
  const phone = normalizePhone(b.phone);
  const email = str("email").toLowerCase();
  const city = str("city");
  const state = str("state");
  const message = str("message");
  const qtyRaw = str("quantity");
  const quantity = Number(qtyRaw);
  const productId = str("product");
  const errors = {};

  if (!name) errors.name = "Enter your name.";
  else if (name.length > 100) errors.name = "Name is too long.";
  if (business_name.length > 150) errors.business_name = "Business name is too long.";
  if (!/^[6-9]\d{9}$/.test(phone)) errors.phone = "Enter a valid 10-digit mobile number.";
  if (email && (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) errors.email = "Enter a valid email address.";
  if (!city) errors.city = "Enter your city.";
  else if (city.length > 100) errors.city = "City is too long.";
  if (!state) errors.state = "Enter your state.";
  else if (state.length > 100) errors.state = "State is too long.";
  if (!/^\d+$/.test(qtyRaw) || quantity < 1 || quantity > MAX_QTY) errors.quantity = `Enter a quantity between 1 and ${MAX_QTY}.`;
  if (message.length > 2000) errors.message = "Message must be under 2000 characters.";

  let product = null;
  if (productId) {
    if (/^[a-f\d]{24}$/i.test(productId)) product = await Product.findOne({ _id: productId, status: 1 }).select("title");
    if (!product) errors.product = "This product is no longer available.";
  }
  if (Object.keys(errors).length) return fail(res, 422, "Please check the form", errors);

  await BulkEnquiry.create({
    name,
    business_name,
    phone,
    email,
    city,
    state,
    quantity,
    message,
    product: product?._id || null,
    product_title: product?.title || "",
  });
  ok(res, null, {}, "Thanks! Our team will contact you with a quotation soon.");
});

module.exports = router;
