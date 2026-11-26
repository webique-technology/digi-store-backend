const jwt = require("jsonwebtoken");
const Admin = require("../models/Admin");
const Customer = require("../models/Customer");
const { fail } = require("../utils/respond");
const { csrfMatches } = require("../utils/session");

const MODELS = { admin: Admin, customer: Customer };
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const verify = async (kind, token) => {
  const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
  if (payload.kind !== kind) return null;
  const user = await MODELS[kind].findById(payload.id);
  if (!user || (payload.v || 0) !== (user.token_version || 0)) return null;
  return user;
};

const requireLogin = (kind) => async (req, res, next) => {
  const token = req.cookies[`${kind}_token`];
  if (!token) return fail(res, 401, "Please log in");

  let user;
  try {
    user = await verify(kind, token);
  } catch {
    return fail(res, 401, "Session expired, please log in again");
  }
  if (!user) return fail(res, 401, "Please log in");

  if (kind === "admin" && !SAFE_METHODS.has(req.method) && !csrfMatches(token, req.get("x-csrf-token")))
    return fail(res, 403, "Security check failed. Please reload the page and try again.");

  req[kind] = user;
  next();
};

// Sets req.admin / req.customer when a valid session exists; never blocks the request
const optionalLogin = (kind) => async (req, res, next) => {
  try {
    const token = req.cookies[`${kind}_token`];
    if (token) req[kind] = (await verify(kind, token)) || undefined;
  } catch {}
  next();
};

module.exports = requireLogin("admin");
module.exports.customerAuth = requireLogin("customer");
module.exports.optionalAdmin = optionalLogin("admin");
module.exports.optionalCustomer = optionalLogin("customer");
