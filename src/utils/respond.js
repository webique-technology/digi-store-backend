const ok = (res, data = null, meta = {}, message = "") =>
  res.json({ success: true, data, message, meta });

const fail = (res, status, message, data = null) =>
  res.status(status).json({ success: false, data, message, meta: {} });

const paginate = (query, maxLimit = 60) => {
  const page = Math.max(1, parseInt(query.page) || 1);
  const limit = Math.min(maxLimit, Math.max(1, parseInt(query.limit) || 12));
  return { page, limit, skip: (page - 1) * limit };
};

const pageMeta = (total, page, limit) => ({ total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) });

const slugify = (s = "") =>
  String(s).toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

const escapeRegex = (s = "") => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

module.exports = { ok, fail, paginate, pageMeta, slugify, escapeRegex };
