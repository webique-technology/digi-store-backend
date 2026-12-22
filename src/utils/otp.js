// SMS OTP via 2Factor.in. NODE_ENV=development never contacts 2Factor: codes are printed to the console.
// Elsewhere without OTP_URL_KEY it falls back to DEV_OTP outside production.

const crypto = require("crypto");
const logger = require("../config/logger");
const { outboundFetch } = require("./outbound");
const { maskPhone } = require("./pii");

const API = "https://2factor.in/API/V1";
const TIMEOUT_MS = 10000;

const apiKey = process.env.OTP_URL_KEY || "";
const TEMPLATE = "OTP1";

// The static dev OTP must never work on a production server
const devOtp = () => (process.env.NODE_ENV === "production" ? "" : process.env.DEV_OTP || "");

const consoleMode = process.env.NODE_ENV === "development";
const CONSOLE_OTP_TTL_MS = 10 * 60 * 1000;
const consoleCodes = new Map();

const otpAvailable = () => Boolean(consoleMode || apiKey || devOtp());

const envNum = (name, fallback) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback);
const COOLDOWN_SEC = envNum("OTP_RESEND_COOLDOWN_SEC", 30);
const MAX_SENDS = envNum("OTP_MAX_SENDS", 3);
const WINDOW_MS = envNum("OTP_SEND_WINDOW_MIN", 15) * 60 * 1000;

// In memory, like middleware/rateLimit: fine for a single API process
const sends = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [k, t] of sends) if (now - t[t.length - 1] >= WINDOW_MS) sends.delete(k);
}, 60 * 1000).unref();

const recentSends = (key, now) => (sends.get(key) || []).filter((t) => now - t < WINDOW_MS);

// Seconds until this number may get another OTP: the cooldown after the last send,
// or until the oldest send leaves the window once MAX_SENDS is reached
const waitSeconds = (times, now) => {
  if (!times.length) return 0;
  const until = times.length >= MAX_SENDS ? times[0] + WINDOW_MS : times[times.length - 1] + COOLDOWN_SEC * 1000;
  return Math.max(0, Math.ceil((until - now) / 1000));
};

// Express middleware for OTP send routes. Counts the attempt whether or not the SMS then goes out,
// and answers the same for every number so the admin route doesn't reveal which ones exist.
const sendThrottle = (scope) => (req, res, next) => {
  const phone = String(req.body?.phone || "").replace(/\D/g, "").slice(-10);
  if (phone.length !== 10) return next();
  const key = `${scope}|${phone}`;
  const now = Date.now();
  const times = recentSends(key, now);
  const wait = waitSeconds(times, now);
  if (wait) {
    res.set("Retry-After", String(wait));
    const message = times.length >= MAX_SENDS
      ? `Too many OTP requests. Try again in ${Math.ceil(wait / 60)} min.`
      : `Please wait ${wait}s before requesting another OTP.`;
    return res.status(429).json({ success: false, data: { retry_after: wait }, message, meta: {} });
  }
  times.push(now);
  sends.set(key, times);
  res.locals.otpResend = { resend_after: COOLDOWN_SEC, resends_left: MAX_SENDS - times.length };
  next();
};

const httpError = (status, message) => Object.assign(new Error(message), { status });

// The API key (and the OTP when verifying) sit in the URL path; secrets keeps them out of logs and the audit
const call = async (endpoint, path, secrets = []) => {
  let res;
  try {
    res = await outboundFetch(
      `${API}/${encodeURIComponent(apiKey)}/SMS/${path}`,
      { signal: AbortSignal.timeout(TIMEOUT_MS) },
      { provider: "2factor", op: endpoint, secrets: [apiKey, ...secrets] }
    );
  } catch (err) {
    logger.error(`[otp] 2Factor ${endpoint} request failed: ${err.message}`);
    throw httpError(502, "Could not reach the OTP service. Please try again.");
  }
  const json = await res.json().catch(() => ({}));
  return { httpStatus: res.status, status: json.Status, details: String(json.Details || "") };
};

async function sendOtp(phone) {
  if (!otpAvailable()) throw httpError(503, "OTP login is not available");
  if (consoleMode) {
    const code = String(crypto.randomInt(100000, 1000000));
    consoleCodes.set(phone, { code, expires: Date.now() + CONSOLE_OTP_TTL_MS });
    console.log(`[otp] ${maskPhone(phone)}: ${code}  (development: not sent)`);
    return true;
  }
  if (!apiKey) {
    logger.debug(`[otp] dev OTP issued for ${maskPhone(phone)}`);
    return true;
  }
  const path = `${encodeURIComponent(phone)}/AUTOGEN/${TEMPLATE}`;
  const r = await call("send", path);
  if (r.status !== "Success") {
    logger.error(`[otp] 2Factor send failed (${r.httpStatus}): ${r.details}`);
    throw httpError(502, "Could not send OTP. Please try again.");
  }
  return true;
}

async function verifyOtp(phone, code) {
  const otp = String(code ?? "").trim();
  if (!/^\d{4,6}$/.test(otp)) return false;
  if (consoleMode) {
    const entry = consoleCodes.get(phone);
    if (!entry || entry.expires < Date.now() || entry.code !== otp) return false;
    consoleCodes.delete(phone);
    return true;
  }
  if (!apiKey) return Boolean(devOtp()) && otp === devOtp();

  const r = await call("verify", `VERIFY3/${encodeURIComponent(phone)}/${otp}`, [otp]);
  if (r.status === "Success" && r.details === "OTP Matched") return true;
  if (/OTP Mismatch|OTP Expired|No Entry/i.test(r.details)) return false;
  logger.error(`[otp] 2Factor verify failed (${r.httpStatus}): ${r.details}`);
  throw httpError(502, "Could not verify OTP. Please try again.");
}

module.exports = { otpAvailable, sendOtp, verifyOtp, sendThrottle };
