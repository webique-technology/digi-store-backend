const Order = require("../models/Order");
const PaymentEvent = require("../models/PaymentEvent");
const logger = require("../config/logger");

const SOURCES = new Set(["webhook", "polling", "status_page", "checkout", "admin", "system"]);

// Records one payment event and stamps the order with it as the latest payment update.
// Never throws: an audit write must not break a payment or refund.
const record = async (fields, order = null) => {
  try {
    const o = order || (fields.order ? await Order.findById(fields.order).select("order_number customer") : null);
    const doc = {
      kind: "internal",
      ...fields,
      source: SOURCES.has(fields.source) ? fields.source : "system",
      order: o?._id || fields.order || null,
      order_number: o?.order_number || fields.order_number || null,
      customer: o?.customer || fields.customer || null,
    };
    const saved = await PaymentEvent.create(doc);
    if (doc.order && doc.kind === "internal") {
      await Order.updateOne(
        { _id: doc.order },
        { $set: { payment_last_update: { source: doc.source, event: doc.event, state: doc.state || null, at: saved.created_at, event_id: saved._id } } }
      );
    }
    return saved;
  } catch (err) {
    logger.error({ err, event: fields.event, order: String(fields.order || "") }, "Payment audit write failed");
    return null;
  }
};

module.exports = { record };
