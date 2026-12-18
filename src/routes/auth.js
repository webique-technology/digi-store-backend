const router = require("express").Router();
const auth = require("../middleware/auth");
const { otpAvailable, sendOtp, verifyOtp, sendThrottle } = require("../utils/otp");
const bcrypt = require("bcryptjs");
const rateLimit = require("../middleware/rateLimit");
const { normalizePhone, startSession, endSession, csrfFor } = require("../utils/session");
const Admin = require("../models/Admin");
const Order = require("../models/Order");
const Message = require("../models/Message");
const Product = require("../models/Product");
const Banner = require("../models/Banner");
const Subscriber = require("../models/Subscriber");
const { ok, fail } = require("../utils/respond");
const { recordAuth } = require("../middleware/adminAudit");

const publicAdmin = (a) => ({ id: a.id, name: a.name, email: a.email, phone: a.phone, role: a.role });

const loggedIn = (res, admin) => {
  const token = startSession(res, "admin", admin);
  ok(res, { admin: publicAdmin(admin), csrf_token: csrfFor(token) });
};

// Compared against when the account doesn't exist so response time doesn't reveal valid logins
const DUMMY_HASH = bcrypt.hashSync("dummy-password-for-timing", 12);

const MIN = 60 * 1000;
const byPhone = (req) => normalizePhone(req.body.phone);
const loginId = (req) => (req.body.email ? String(req.body.email).toLowerCase().trim() : byPhone(req));
const loginLimit = [
  rateLimit({ name: "admin-login-ip", windowMs: 15 * MIN, max: 30 }),
  rateLimit({ name: "admin-login", windowMs: 15 * MIN, max: 5, key: loginId }),
  rateLimit({ name: "admin-login-account", windowMs: 15 * MIN, max: 20, key: loginId, perIp: false }),
];
const otpSendLimit = [rateLimit({ name: "admin-otp-send-ip", windowMs: 60 * MIN, max: 15 }), sendThrottle("admin")];
const otpVerifyLimit = rateLimit({ name: "admin-otp-verify", windowMs: 15 * MIN, max: 5, key: byPhone, perIp: false });

router.post("/login", loginLimit, async (req, res) => {
  const { email, phone } = req.body;
  const password = typeof req.body.password === "string" ? req.body.password : "";
  if ((!email && !phone) || !password) return fail(res, 422, "Login details are required");

  const query = email ? { email: String(email).toLowerCase().trim() } : { phone: normalizePhone(phone) };
  const admin = await Admin.findOne(query).select("+password");
  const valid = admin ? await admin.checkPassword(password) : await bcrypt.compare(password, DUMMY_HASH);
  if (!admin || !valid) {
    recordAuth(req, "Failed sign-in", { admin, success: false, note: `Password · ${email ? "email" : "phone"} ${loginId(req) || "-"}` });
    return fail(res, 401, "Invalid login details");
  }
  recordAuth(req, "Signed in", { admin, note: "Password" });
  loggedIn(res, admin);
});

router.post("/otp/send", otpSendLimit, async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (phone.length !== 10) return fail(res, 422, "Enter a valid 10-digit mobile number", { phone: "Enter a valid 10-digit mobile number" });
  // Checked before the lookup so the response doesn't reveal which numbers belong to admins
  if (!otpAvailable()) return fail(res, 503, "OTP login is not available");
  if (await Admin.exists({ phone })) await sendOtp(phone);
  ok(res, res.locals.otpResend, {}, "If this number belongs to an admin, an OTP has been sent");
});

router.post("/otp/verify", otpVerifyLimit, async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const admin = phone.length === 10 && (await Admin.findOne({ phone }));
  if (!admin || !(await verifyOtp(phone, req.body.otp))) {
    recordAuth(req, "Failed sign-in", { admin: admin || null, success: false, note: `OTP · phone ${phone || "-"}` });
    return fail(res, 401, "Invalid mobile number or OTP");
  }
  recordAuth(req, "Signed in", { admin, note: "OTP" });
  loggedIn(res, admin);
});

// Clears the cookie even with a stale CSRF token; bumping token_version revokes the admin's other sessions
router.post("/logout", auth.optionalAdmin, async (req, res) => {
  endSession(res, "admin");
  if (req.admin) {
    await Admin.updateOne({ _id: req.admin._id }, { $inc: { token_version: 1 } });
    recordAuth(req, "Signed out", { admin: req.admin });
  }
  ok(res);
});

router.get("/me", auth, (req, res) =>
  ok(res, { admin: publicAdmin(req.admin), csrf_token: csrfFor(req.cookies.admin_token) })
);

router.post("/password", auth, rateLimit({ name: "admin-password", windowMs: 15 * MIN, max: 5, key: (req) => req.admin.id, perIp: false }), async (req, res) => {
  const current_password = typeof req.body.current_password === "string" ? req.body.current_password : "";
  const new_password = typeof req.body.new_password === "string" ? req.body.new_password : "";
  if (new_password.length < 10 || new_password.length > 128)
    return fail(res, 422, "Validation failed", { new_password: "Use 10 to 128 characters" });

  const admin = await Admin.findById(req.admin.id).select("+password");
  if (!(await admin.checkPassword(current_password || ""))) {
    recordAuth(req, "Password change failed", { admin, success: false, note: "Wrong current password" });
    return fail(res, 422, "Validation failed", { current_password: "Current password is wrong" });
  }
  if (await admin.checkPassword(new_password))
    return fail(res, 422, "Validation failed", { new_password: "Choose a password different from your current one" });

  admin.password = new_password;
  admin.token_version = (admin.token_version || 0) + 1;
  await admin.save();
  // Other sessions are now revoked; keep this one signed in with a fresh token
  const token = startSession(res, "admin", admin);
  recordAuth(req, "Changed password", { admin, note: "Other sessions signed out" });
  ok(res, { csrf_token: csrfFor(token) }, {}, "Password updated");
});

router.get("/stats", auth, async (req, res) => {
  const [orders_new, orders_total, messages_unread, products, low_stock, banners, subscribers] = await Promise.all([
    Order.countDocuments({ status: "new" }),
    Order.countDocuments(),
    Message.countDocuments({ is_read: false }),
    Product.countDocuments(),
    Product.countDocuments({ stock: { $lte: 3 } }),
    Banner.countDocuments(),
    Subscriber.countDocuments(),
  ]);
  ok(res, { orders_new, orders_total, messages_unread, products, low_stock, banners, subscribers });
});

module.exports = router;
