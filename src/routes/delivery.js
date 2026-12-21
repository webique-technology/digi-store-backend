const router = require("express").Router();
const rateLimit = require("../middleware/rateLimit");
const shiprocket = require("../utils/shiprocket");
const { ok, fail } = require("../utils/respond");

const MIN = 60 * 1000;
const CACHE_MS = 6 * 60 * MIN;
const CACHE_MAX = 5000;
// Typical parcel used for estimates; the real package is entered when the order ships
const ESTIMATE_WEIGHT = Number(process.env.SHIPROCKET_ESTIMATE_WEIGHT) || 0.5;

const limit = rateLimit({ name: "delivery-estimate", windowMs: 10 * MIN, max: 40 });
const cache = new Map(); // pincode -> { at, value }

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// Shiprocket's "Dec 24, 2026" as "2026-12-24", independent of the server's timezone
const toDate = (etd) => {
  const m = String(etd || "").match(/^([A-Za-z]{3})[a-z]*\s+(\d{1,2}),\s*(\d{4})/);
  const month = m ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
  return month < 0 ? null : `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
};

// Whether we deliver to a pincode, the earliest delivery date and whether COD is offered there
router.get("/estimate", limit, async (req, res) => {
  const pincode = String(req.query.pincode || "").trim();
  if (!/^[1-9]\d{5}$/.test(pincode)) return fail(res, 422, "Enter a valid 6-digit pincode", { pincode: "Enter a valid 6-digit pincode" });
  if (!shiprocket.configured()) return fail(res, 503, "Delivery estimates are not available right now");

  const hit = cache.get(pincode);
  if (hit && Date.now() - hit.at < CACHE_MS) return ok(res, hit.value);

  try {
    const { couriers } = await shiprocket.serviceability({ pincode, weight: ESTIMATE_WEIGHT, cod: false });
    // COD availability needs its own query: Shiprocket filters couriers by payment type
    const cod = couriers.length ? (await shiprocket.serviceability({ pincode, weight: ESTIMATE_WEIGHT, cod: true })).couriers : [];
    const fastest = couriers.filter((c) => c.days).sort((a, b) => a.days - b.days)[0];
    const value = {
      pincode,
      serviceable: couriers.length > 0,
      cod_available: cod.some((c) => c.cod),
      days: fastest?.days ?? null,
      delivery_by: toDate(fastest?.etd),
    };
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(pincode, { at: Date.now(), value });
    ok(res, value);
  } catch (err) {
    req.log.warn({ err: err.message, pincode }, "Delivery estimate failed");
    fail(res, 502, "Couldn't check delivery for this pincode right now. Please try again.");
  }
});

module.exports = router;
