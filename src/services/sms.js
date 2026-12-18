// Order SMS via 2Factor transactional SMS. India's DLT rules reject any text that doesn't match an
// approved template exactly, so each message's text comes from .env and is skipped while it is empty.

const Order = require("../models/Order");
const logger = require("../config/logger");

const API = "https://2factor.in/API/R1/";
const TIMEOUT_MS = 10000;

const apiKey = process.env.TWOFACTOR_API_KEY || "";
const sender = process.env.TWOFACTOR_SENDER_ID || "";
const peid = process.env.TWOFACTOR_DLT_ENTITY_ID || "";
// NODE_ENV=development prints messages to the console instead of sending them
const consoleMode = process.env.NODE_ENV === "development";

const EVENTS = {
  placed: "TWOFACTOR_SMS_ORDER_PLACED",
  shipped: "TWOFACTOR_SMS_ORDER_SHIPPED",
  delivered: "TWOFACTOR_SMS_ORDER_DELIVERED",
  refund_initiated: "TWOFACTOR_SMS_REFUND_INITIATED",
  refund_completed: "TWOFACTOR_SMS_REFUND_COMPLETED",
};

const rupees = (n) => {
  const v = Math.round(Number(n || 0) * 100) / 100;
  return v.toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 });
};

// DLT variables are capped at 30 characters
const varsFor = (o) => ({
  name: String(o.customer_name || "Customer").trim().split(/\s+/)[0].slice(0, 30),
  order: o.order_number,
  amount: rupees(o.total),
  refund: rupees((o.refund?.amount_paise || 0) / 100),
  courier: String(o.shipment?.courier || "").slice(0, 30),
  awb: o.shipment?.awb || "",
});

const render = (text, vars) => text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

async function sendSms(phone, msg, ctid) {
  const to = String(phone).replace(/\D/g, "").slice(-10);
  if (consoleMode) {
    console.log(`[sms] ${to}: ${msg}  (development: not sent)`);
    return "console";
  }
  const body = new URLSearchParams({ module: "TRANS_SMS", apikey: apiKey, to: `91${to}`, from: sender, msg });
  if (peid) body.set("peid", peid);
  if (ctid) body.set("ctid", ctid);
  const res = await fetch(API, { method: "POST", body, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const json = await res.json().catch(() => ({}));
  if (json.Status !== "Success") throw new Error(`2Factor rejected the SMS (${res.status}): ${json.Details || "no details"}`);
  return json.Details;
}

const enabled = (event) => Boolean((consoleMode || (apiKey && sender)) && process.env[EVENTS[event]]);

// Each event goes out at most once per order: the sms.<event> stamp is claimed before sending
async function deliver(orderId, event) {
  const key = `sms.${event}`;
  const order = await Order.findOneAndUpdate({ _id: orderId, [key]: null }, { $set: { [key]: new Date() } }, { returnDocument: "after" });
  if (!order) return;
  const env = EVENTS[event];
  const msg = render(process.env[env], varsFor(order));
  const id = await sendSms(order.phone, msg, process.env[`${env}_CTID`]);
  logger.info({ order: order.order_number, event, id }, "Order SMS sent");
}

// Fire and forget: an SMS failure must never fail the order action that triggered it
const notifyOrder = (orderId, event) => {
  if (!EVENTS[event]) throw new Error(`Unknown SMS event ${event}`);
  if (!orderId || !enabled(event)) return;
  deliver(orderId, event).catch((err) => logger.error({ err, orderId: String(orderId), event }, "Order SMS failed"));
};

module.exports = { notifyOrder, sendSms };
