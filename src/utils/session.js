const crypto = require("crypto");
const jwt = require("jsonwebtoken");

const HOUR = 60 * 60 * 1000;
const TTL = { admin: 12 * HOUR, customer: 7 * 24 * HOUR };

// Secure cookies work on http://localhost in Chromium/Firefox; set COOKIE_SECURE=false only for other local browsers.
const secure = process.env.COOKIE_SECURE !== "false";

// With the API on its own subdomain (api.digiarts.co.in), set COOKIE_DOMAIN=digiarts.co.in so the website's
// own server (Next.js middleware guarding /admin and /account) also receives the session cookie.
const domain = process.env.COOKIE_DOMAIN || undefined;

const cookieOpts = (kind) => ({
  httpOnly: true,
  secure,
  sameSite: kind === "admin" ? "strict" : "lax",
  path: "/",
  ...(domain ? { domain } : {}),
});

const normalizePhone = (v) => String(v || "").replace(/\D/g, "").slice(-10);

// The JWT carries the user's token_version so bumping it revokes every issued session.
const startSession = (res, kind, user) => {
  const token = jwt.sign({ id: user.id, kind, v: user.token_version || 0 }, process.env.JWT_SECRET, {
    algorithm: "HS256",
    expiresIn: TTL[kind] / 1000,
  });
  res.cookie(`${kind}_token`, token, { ...cookieOpts(kind), maxAge: TTL[kind] });
  return token;
};

const endSession = (res, kind) => {
  res.clearCookie(`${kind}_token`, cookieOpts(kind));
  // Remove readable flag cookies set by older versions
  res.clearCookie(`${kind}_session`, { path: "/" });
};

// Stateless CSRF token bound to the session token; only same-origin JS can read it from the API response.
const csrfFor = (token) =>
  crypto.createHmac("sha256", process.env.JWT_SECRET).update(`csrf:${token}`).digest("base64url");

const csrfMatches = (token, sent) => {
  if (!token || typeof sent !== "string" || !sent) return false;
  const a = Buffer.from(csrfFor(token));
  const b = Buffer.from(sent);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

module.exports = { normalizePhone, startSession, endSession, csrfFor, csrfMatches };
