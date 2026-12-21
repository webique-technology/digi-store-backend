const Setting = require("../models/Setting");

const ANNOUNCEMENT_DEFAULT = {
  enabled: true,
  message: "Free shipping on orders above Rs 999",
  link: "",
  link_text: "",
};

const getAnnouncement = async () => {
  const doc = await Setting.findOne({ key: "announcement" }).lean();
  return { ...ANNOUNCEMENT_DEFAULT, ...(doc?.value || {}) };
};

const isSafeLink = (link) => {
  if (link.startsWith("/")) return !link.startsWith("//") && !link.includes("\\");
  try {
    const url = new URL(link);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
};

const validateAnnouncement = (body = {}) => {
  const value = {
    enabled: body.enabled === true,
    message: String(body.message || "").trim(),
    link: String(body.link || "").trim(),
    link_text: String(body.link_text || "").trim(),
  };
  const errors = {};
  if (value.enabled && !value.message) errors.message = "Enter a message, or turn the bar off.";
  else if (value.message.length > 120) errors.message = "Keep the message under 120 characters.";
  if (value.link && (value.link.length > 300 || !isSafeLink(value.link)))
    errors.link = "Use a shop path like /products, or a full https:// link.";
  if (value.link_text.length > 30) errors.link_text = "Keep the link text under 30 characters.";
  return { value, errors };
};

const SHIPPING_MODES = ["free_above", "free", "flat"];
const SHIPPING_DEFAULT = {
  mode: "free_above",
  flat_rate: Number(process.env.SHIPPING_FLAT) || 80,
  free_above: Number(process.env.SHIPPING_FREE_ABOVE) || 999,
};

const getShipping = async () => {
  const doc = await Setting.findOne({ key: "shipping" }).lean();
  return { ...SHIPPING_DEFAULT, ...(doc?.value || {}) };
};

const money = (v) => (v === "" || v == null ? NaN : Math.round(Number(v) * 100) / 100);

const validateShipping = (body = {}) => {
  const value = {
    mode: SHIPPING_MODES.includes(body.mode) ? body.mode : "",
    flat_rate: money(body.flat_rate),
    free_above: money(body.free_above),
  };
  const errors = {};
  if (!value.mode) errors.mode = "Choose how delivery is charged.";
  if (value.mode !== "free") {
    if (!Number.isFinite(value.flat_rate) || value.flat_rate <= 0 || value.flat_rate > 10000)
      errors.flat_rate = "Enter a delivery charge between ₹1 and ₹10,000.";
  }
  if (value.mode === "free_above") {
    if (!Number.isFinite(value.free_above) || value.free_above <= 0 || value.free_above > 1000000)
      errors.free_above = "Enter an order amount above ₹0.";
  }
  // Keep the other amounts when they aren't used, so switching modes back restores them
  if (!Number.isFinite(value.flat_rate)) value.flat_rate = SHIPPING_DEFAULT.flat_rate;
  if (!Number.isFinite(value.free_above)) value.free_above = SHIPPING_DEFAULT.free_above;
  return { value, errors };
};

module.exports = { getAnnouncement, validateAnnouncement, getShipping, validateShipping };
