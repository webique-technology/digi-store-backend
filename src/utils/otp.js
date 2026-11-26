// OTP provider wrapper. Swap these two functions for a real SMS provider later;
// nothing else in the app needs to change.

const logger = require("../config/logger");

// The static dev OTP must never work on a production server
const devOtp = () => (process.env.NODE_ENV === "production" ? "" : process.env.DEV_OTP || "");

const otpAvailable = () => Boolean(devOtp());

async function sendOtp(phone) {
  if (!otpAvailable()) throw Object.assign(new Error("OTP login is not available"), { status: 503 });
  logger.debug(`[otp] sent to ${phone}`);
  return true;
}

async function verifyOtp(phone, code) {
  return otpAvailable() && String(code ?? "").trim() === devOtp();
}

module.exports = { otpAvailable, sendOtp, verifyOtp };
