const router = require("express").Router();
const meta = require("../services/meta");
const rateLimit = require("../middleware/rateLimit");
const { optionalCustomer } = require("../middleware/auth");
const { fail } = require("../utils/respond");

// Purchase is left out on purpose: it is only sent by the server once PhonePe confirms the payment
const EVENTS = new Set(["ViewContent", "AddToCart", "InitiateCheckout", "AddPaymentInfo"]);
const EVENT_ID = /^[A-Za-z0-9-]{16,64}$/;
const PRODUCT_ID = /^[a-f0-9]{24}$/i;
const MAX_ITEMS = 100;

const limiter = rateLimit({ name: "events", windowMs: 60 * 1000, max: 60 });
const allowedOrigins = new Set(String(process.env.CLIENT_URL || "").split(",").map((o) => o.trim()).filter(Boolean));

// Page address without its query string, which can carry order numbers
const pageUrl = (raw) => {
  try {
    const u = new URL(String(raw));
    return allowedOrigins.has(u.origin) ? `${u.origin}${u.pathname}` : null;
  } catch {
    return null;
  }
};

// Server copy of a browser pixel event, sent to Meta with the same event id so the two are counted once
router.post("/", limiter, optionalCustomer, (req, res) => {
  const { event, event_id, url, contents, value } = req.body;
  const page = pageUrl(url);
  const items = (Array.isArray(contents) ? contents.slice(0, MAX_ITEMS) : [])
    .map((c) => ({ id: String(c?.id), quantity: Number(c?.quantity) }))
    .filter((c) => PRODUCT_ID.test(c.id) && Number.isInteger(c.quantity) && c.quantity > 0 && c.quantity <= 1000);
  const amount = Number(value);
  if (!EVENTS.has(event) || !EVENT_ID.test(String(event_id)) || !page || !items.length || !Number.isFinite(amount) || amount < 0)
    return fail(res, 422, "Invalid event");

  res.status(204).end();
  if (!meta.enabled) return;

  const c = req.customer;
  meta.deliver({
    event_name: event,
    event_time: Math.floor(Date.now() / 1000),
    event_id,
    action_source: "website",
    event_source_url: page,
    user_data: meta.userData({ email: c?.email, phone: c?.phone, name: c?.name, customerId: c?._id, client: meta.clientOf(req) }),
    custom_data: {
      currency: "INR",
      value: amount,
      content_type: "product",
      content_ids: items.map((i) => i.id),
      contents: items,
      num_items: items.reduce((n, i) => n + i.quantity, 0),
    },
  });
});

module.exports = router;
