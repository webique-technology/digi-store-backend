const { fail } = require("../utils/respond");

// In-memory fixed-window limiter; fine for a single API process.
const buckets = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.reset <= now) buckets.delete(k);
}, 60 * 1000).unref();

// perIp: false counts across all IPs, so a spoofed X-Forwarded-For cannot reset it
module.exports = ({ name, windowMs, max, key = () => "", perIp = true }) =>
  (req, res, next) => {
    const id = `${name}|${perIp ? req.ip : ""}|${key(req)}`;
    const now = Date.now();
    let b = buckets.get(id);
    if (!b || b.reset <= now) buckets.set(id, (b = { count: 0, reset: now + windowMs }));
    if (++b.count > max) {
      res.set("Retry-After", String(Math.ceil((b.reset - now) / 1000)));
      return fail(res, 429, "Too many attempts. Please wait a few minutes and try again.");
    }
    next();
  };
