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

module.exports = { getAnnouncement, validateAnnouncement };
