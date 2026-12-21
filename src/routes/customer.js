const router = require("express").Router();
const { customerAuth, optionalCustomer } = require("../middleware/auth");
const rateLimit = require("../middleware/rateLimit");
const Customer = require("../models/Customer");
const Order = require("../models/Order");
const { sendOtp, verifyOtp, sendThrottle } = require("../utils/otp");
const { normalizePhone, startSession, endSession } = require("../utils/session");
const { ok, fail, paginate, pageMeta } = require("../utils/respond");
const shipping = require("../services/shipping");

const MIN = 60 * 1000;
const byPhone = (req) => normalizePhone(req.body.phone);
// Per-IP cap on top of the per-number throttle, against SMS pumping across many numbers
const otpSendLimit = [rateLimit({ name: "otp-send-ip", windowMs: 60 * MIN, max: 15 }), sendThrottle("customer")];
const otpVerifyLimit = rateLimit({ name: "otp-verify", windowMs: 15 * MIN, max: 5, key: byPhone, perIp: false });
const trackLimit = rateLimit({ name: "track", windowMs: 10 * MIN, max: 30 });

const invalidPhone = (res) => fail(res, 422, "Enter a valid 10-digit mobile number", { phone: "Enter a valid 10-digit mobile number" });

router.post("/otp/send", otpSendLimit, async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (phone.length !== 10) return invalidPhone(res);
  await sendOtp(phone);
  ok(res, res.locals.otpResend, {}, "OTP sent");
});

router.post("/otp/verify", otpVerifyLimit, async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (phone.length !== 10) return invalidPhone(res);
  if (!(await verifyOtp(phone, req.body.otp))) return fail(res, 422, "Invalid OTP", { otp: "Invalid OTP" });

  const customer = await Customer.findOneAndUpdate({ phone }, { $setOnInsert: { phone } }, { upsert: true, returnDocument: "after" });
  startSession(res, "customer", customer);
  ok(res, { user: customer });
});

// Lets the storefront ask "who am I" without a readable session cookie; guests get null
router.get("/session", optionalCustomer, (req, res) => ok(res, { user: req.customer || null }));

router.get("/me", customerAuth, (req, res) => ok(res, { user: req.customer }));

router.put("/me", customerAuth, async (req, res) => {
  const { name, email } = req.body;
  req.customer.set({ name: name ?? req.customer.name, email: email ?? req.customer.email });
  await req.customer.save();
  ok(res, { user: req.customer }, {}, "Profile updated");
});

const MAX_ADDRESSES = 10;
const TAGS = ["Home", "Office", "Other"];

const readAddress = (body) => {
  const a = {
    tag: TAGS.includes(body.tag) ? body.tag : "Home",
    name: String(body.name || "").trim(),
    phone: normalizePhone(body.phone),
    line1: String(body.line1 || "").trim(),
    city: String(body.city || "").trim(),
    state: String(body.state || "").trim(),
    pincode: String(body.pincode || "").trim(),
  };
  const errors = {};
  if (!a.name) errors.name = "Enter the recipient's name";
  else if (a.name.length > 80) errors.name = "Name is too long";
  if (a.phone.length !== 10) errors.phone = "Enter a valid 10-digit mobile number";
  if (a.line1.length < 5) errors.line1 = "Enter the complete street address";
  else if (a.line1.length > 200) errors.line1 = "Address is too long";
  if (!a.city) errors.city = "Enter the city";
  else if (a.city.length > 60) errors.city = "City is too long";
  if (!a.state || a.state.length > 60) errors.state = "Choose a state";
  if (!/^\d{6}$/.test(a.pincode)) errors.pincode = "Enter a 6-digit PIN code";
  return { address: a, errors };
};

// Keeps exactly one default whenever the list isn't empty
const ensureDefault = (customer) => {
  if (customer.addresses.length && !customer.addresses.some((a) => a.is_default)) customer.addresses[0].is_default = true;
};

router.get("/addresses", customerAuth, (req, res) => ok(res, req.customer.addresses));

router.post("/addresses", customerAuth, async (req, res) => {
  if (req.customer.addresses.length >= MAX_ADDRESSES)
    return fail(res, 422, `You can save up to ${MAX_ADDRESSES} addresses`);
  const { address, errors } = readAddress(req.body);
  if (Object.keys(errors).length) return fail(res, 422, "Please check the address", errors);

  if (req.body.is_default) req.customer.addresses.forEach((a) => (a.is_default = false));
  req.customer.addresses.push({ ...address, is_default: Boolean(req.body.is_default) });
  ensureDefault(req.customer);
  await req.customer.save();
  ok(res, req.customer.addresses, {}, "Address saved");
});

router.put("/addresses/:id", customerAuth, async (req, res) => {
  const existing = req.customer.addresses.id(req.params.id);
  if (!existing) return fail(res, 404, "Address not found");
  const { address, errors } = readAddress(req.body);
  if (Object.keys(errors).length) return fail(res, 422, "Please check the address", errors);

  existing.set(address);
  await req.customer.save();
  ok(res, req.customer.addresses, {}, "Address updated");
});

router.post("/addresses/:id/default", customerAuth, async (req, res) => {
  const target = req.customer.addresses.id(req.params.id);
  if (!target) return fail(res, 404, "Address not found");
  req.customer.addresses.forEach((a) => (a.is_default = a.id === target.id));
  await req.customer.save();
  ok(res, req.customer.addresses, {}, "Default address updated");
});

router.delete("/addresses/:id", customerAuth, async (req, res) => {
  const target = req.customer.addresses.id(req.params.id);
  if (!target) return fail(res, 404, "Address not found");
  target.deleteOne();
  ensureDefault(req.customer);
  await req.customer.save();
  ok(res, req.customer.addresses, {}, "Address deleted");
});

const ownOrder = (customer) => ({ $or: [{ customer: customer._id }, { phone: customer.phone }], payment_status: { $nin: ["pending", "failed", "expired"] } });

// The customer's orders, including ones placed with their verified phone before logging in
router.get("/orders", customerAuth, async (req, res) => {
  const { page, limit, skip } = paginate(req.query, 50);
  const filter = ownOrder(req.customer);
  const [rows, total] = await Promise.all([
    Order.find(filter, "-customer -payment.attempts -shipment.tracking.events").sort({ created_at: -1 }).skip(skip).limit(limit),
    Order.countDocuments(filter),
  ]);
  ok(res, rows, pageMeta(total, page, limit));
});

router.get("/orders/:number/tracking", customerAuth, trackLimit, async (req, res) => {
  const order = await Order.findOne({ order_number: String(req.params.number), ...ownOrder(req.customer) });
  if (!order) return fail(res, 404, "Order not found");
  const { order: synced, error } = await shipping.syncTracking(order);
  const s = synced.toObject().shipment;
  const shipment = s?.awb
    ? {
        courier: s.courier,
        awb: s.awb,
        etd: s.etd || s.tracking?.etd || null,
        shipped_at: s.shipped_at,
        delivered_at: s.delivered_at,
        tracking: s.tracking?.checked_at
          ? { ...s.tracking, events: (s.tracking.events || []).map(({ image_id, ...e }) => e) }
          : null,
      }
    : null;
  ok(res, { status: synced.status, shipment }, error ? { tracking_error: error } : {});
});

const OPEN_STATUSES = ["new", "confirmed", "shipped"];

// Orders still in progress keep the account alive, so delivery updates and refunds have somewhere to go
const openOrders = (customer) =>
  Order.find({ ...ownOrder(customer), status: { $in: OPEN_STATUSES } }, "order_number status").sort({ created_at: -1 }).limit(5).lean();

const blockIfOpen = async (req, res) => {
  const open = await openOrders(req.customer);
  if (!open.length) return false;
  fail(res, 409, "You have orders that are still in progress. You can delete your account once they are delivered or cancelled.", {
    open_orders: open.map((o) => ({ order_number: o.order_number, status: o.status })),
  });
  return true;
};

const ownPhone = (req, res, next) => {
  req.body = { ...req.body, phone: req.customer.phone };
  next();
};

router.get("/account/deletion", customerAuth, async (req, res) => {
  const open = await openOrders(req.customer);
  ok(res, { open_orders: open.map((o) => ({ order_number: o.order_number, status: o.status })) });
});

router.post("/account/deletion/otp", customerAuth, ownPhone, otpSendLimit, async (req, res) => {
  if (await blockIfOpen(req, res)) return;
  await sendOtp(req.customer.phone);
  ok(res, res.locals.otpResend, {}, "OTP sent");
});

router.delete("/account", customerAuth, ownPhone, otpVerifyLimit, async (req, res) => {
  if (await blockIfOpen(req, res)) return;
  if (!(await verifyOtp(req.customer.phone, req.body.otp))) return fail(res, 422, "Invalid OTP", { otp: "Invalid OTP" });
  // Past orders stay for invoices and returns; removing the customer ends every session for this account
  await Customer.deleteOne({ _id: req.customer._id });
  endSession(res, "customer");
  ok(res, {}, {}, "Account deleted");
});

router.post("/logout", (req, res) => {
  endSession(res, "customer");
  ok(res);
});

module.exports = router;
