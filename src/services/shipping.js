const Order = require("../models/Order");
const logger = require("../config/logger");
const stcs = require("../utils/stcs");
const shiprocket = require("../utils/shiprocket");
const sms = require("./sms");

const MIN = 60 * 1000;
// Views reuse a courier answer for this long before asking again
const FRESH_MS = 20 * MIN;
const BACKGROUND_EVERY_MS = 30 * MIN;
const BACKGROUND_STALE_MS = 2 * 60 * MIN;
const BACKGROUND_BATCH = 25;

const errorText = (err) =>
  (err instanceof stcs.CourierError || err instanceof shiprocket.ShiprocketError) && !err.retryable
    ? err.message
    : "Courier tracking is unavailable right now. Try again in a few minutes.";

// Shipments booked through Shiprocket are tracked there; hand-entered AWBs with Shree Tirupati
const clientFor = (shipment) => (shipment?.provider === "shiprocket" ? shiprocket : stcs);

// Fetches fresh tracking for the order's AWB and stores it; a shipped order the courier reports delivered becomes delivered.
// Returns { order, error }: the order as stored afterwards, and a message when the courier could not be reached.
const syncTracking = async (order, { force = false } = {}) => {
  const awb = order.shipment?.awb;
  if (!awb) return { order };
  const checked = order.shipment.tracking?.checked_at;
  if (!force && checked && Date.now() - checked.getTime() < FRESH_MS) return { order };

  let tracking;
  try {
    tracking = await clientFor(order.shipment).track(awb);
  } catch (err) {
    logger.warn({ err, order: order.order_number }, "Courier tracking failed");
    return { order, error: errorText(err) };
  }

  const now = new Date();
  // Matching on the AWB skips the write if an admin changed it meanwhile
  await Order.updateOne(
    { _id: order._id, "shipment.awb": awb },
    { $set: { "shipment.tracking": { ...tracking, checked_at: now }, ...(tracking.etd ? { "shipment.etd": tracking.etd } : {}) } }
  );
  if (tracking.delivered) {
    const r = await Order.updateOne(
      { _id: order._id, "shipment.awb": awb, status: "shipped" },
      { $set: { status: "delivered", "shipment.delivered_at": now } }
    );
    if (r.modifiedCount) {
      logger.info({ order: order.order_number, awb }, "Courier reports delivered; order marked delivered");
      sms.notifyOrder(order._id, "delivered");
    }
  }
  return { order: (await Order.findById(order._id)) || order };
};

const refreshShipped = async () => {
  const stale = new Date(Date.now() - BACKGROUND_STALE_MS);
  const orders = await Order.find({
    status: "shipped",
    "shipment.awb": { $type: "string" },
    $or: [{ "shipment.tracking.checked_at": { $exists: false } }, { "shipment.tracking.checked_at": { $lt: stale } }],
  })
    .sort({ "shipment.tracking.checked_at": 1 })
    .limit(BACKGROUND_BATCH);
  let failures = 0;
  for (const o of orders) {
    const { error } = await syncTracking(o, { force: true });
    if (error && ++failures >= 3) break;
  }
};

let timer = null;

const startTracker = () => {
  if (timer) return;
  timer = setInterval(() => refreshShipped().catch((err) => logger.error({ err }, "Shipment tracking run failed")), BACKGROUND_EVERY_MS);
  timer.unref();
};

module.exports = { syncTracking, startTracker, COURIER: stcs.COURIER };
