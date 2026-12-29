const crypto = require("crypto");
const Order = require("../models/Order");
const logger = require("../config/logger");
const { outboundFetch } = require("../utils/outbound");

const API_VERSION = "v26.0";
const PIXEL_ID = process.env.META_PIXEL_ID || "2276001836084913";
const TOKEN = process.env.META_CAPI_TOKEN || "";
const TEST_CODE = process.env.META_TEST_EVENT_CODE || "";
const TIMEOUT_MS = 10000;
const RETRY_DELAYS_MS = [0, 5000, 30000];

const enabled = Boolean(TOKEN);

const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");
const hashed = (v) => (v ? [sha256(v)] : undefined);
const lower = (v) => String(v || "").trim().toLowerCase();
const letters = (v) => lower(v).replace(/[^\p{L}\p{M}\p{N}]/gu, "");

// Meta only accepts contact details as SHA-256 of the normalised value; IP, user agent and its own cookies go as they are
const userData = ({ email, phone, name, city, state, pincode, customerId, client = {} }) => {
  const [first, ...rest] = lower(name).split(/\s+/);
  const digits = String(phone || "").replace(/\D/g, "").slice(-10);
  return {
    em: hashed(lower(email)),
    ph: hashed(digits.length === 10 ? `91${digits}` : ""),
    fn: hashed(letters(first)),
    ln: hashed(letters(rest.join(""))),
    ct: hashed(letters(city)),
    st: hashed(letters(state)),
    zp: hashed(lower(pincode)),
    country: hashed("in"),
    external_id: hashed(customerId ? String(customerId) : ""),
    client_ip_address: client.ip || undefined,
    client_user_agent: client.user_agent || undefined,
    fbp: client.fbp || undefined,
    fbc: client.fbc || undefined,
  };
};

const FB_COOKIE = /^fb\.\d\.\d+\.[\w.-]{1,500}$/;
const clientOf = (req) => ({
  ip: req.ip || null,
  user_agent: String(req.get("user-agent") || "").slice(0, 500) || null,
  fbp: FB_COOKIE.test(req.cookies._fbp) ? req.cookies._fbp : null,
  fbc: FB_COOKIE.test(req.cookies._fbc) ? req.cookies._fbc : null,
});

const send = async (event) => {
  const res = await outboundFetch(
    `https://graph.facebook.com/${API_VERSION}/${PIXEL_ID}/events`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: [event], access_token: TOKEN, ...(TEST_CODE ? { test_event_code: TEST_CODE } : {}) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
    { provider: "meta", op: event.event_name }
  );
  if (!res.ok) throw Object.assign(new Error(`Meta answered ${res.status}`), { retryable: res.status >= 500 || res.status === 429 });
};

// Never throws: tracking must not affect a payment or a page. The event id stays the same on a retry, so Meta drops repeats.
const deliver = async (event) => {
  for (const [n, delay] of RETRY_DELAYS_MS.entries()) {
    if (delay) await new Promise((r) => setTimeout(r, delay).unref());
    try {
      await send(event);
      return true;
    } catch (err) {
      if (err.retryable === false || n === RETRY_DELAYS_MS.length - 1) {
        logger.warn({ err, event: event.event_name, id: event.event_id }, "Meta event not delivered");
        return false;
      }
    }
  }
};

const purchaseItems = (order) => order.items.map((i) => ({ id: String(i.product), quantity: i.qty, item_price: i.unit_price }));

// The browser sends the same event with the order number as eventID, so Meta counts the pair once
const purchase = async (orderId, sourceUrl) => {
  if (!enabled) return false;
  try {
    const order = await Order.findById(orderId).select("+meta_client");
    if (order?.payment_status !== "paid") return false;
    const contents = purchaseItems(order);
    const paidAt = Math.min(Date.now(), order.payment?.paid_at?.getTime() || Date.now());
    return await deliver({
      event_name: "Purchase",
      event_time: Math.floor(paidAt / 1000),
      event_id: order.order_number,
      action_source: "website",
      event_source_url: sourceUrl,
      user_data: userData({
        email: order.email,
        phone: order.phone,
        name: order.customer_name,
        city: order.city,
        state: order.state,
        pincode: order.pincode,
        customerId: order.customer,
        client: order.meta_client || {},
      }),
      custom_data: {
        currency: "INR",
        value: order.total,
        order_id: order.order_number,
        content_type: "product",
        content_ids: contents.map((c) => c.id),
        contents,
        num_items: contents.reduce((n, c) => n + c.quantity, 0),
      },
    });
  } catch (err) {
    logger.error({ err, order: String(orderId) }, "Meta purchase event failed");
    return false;
  }
};

module.exports = { enabled, deliver, purchase, purchaseItems, userData, clientOf };
