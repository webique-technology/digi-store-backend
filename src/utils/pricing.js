const TIERS = [
  { qty: 50, discount: 25 },
  { qty: 30, discount: 20 },
  { qty: 10, discount: 10 },
  { qty: 5, discount: 5 },
];

const round = (n) => Math.round(n * 100) / 100;

const bulkDiscount = (qty) => (TIERS.find((t) => qty >= t.qty) || { discount: 0 }).discount;

const unitPrice = (price, qty) => round((price * (100 - bulkDiscount(qty))) / 100);

const effectivePrice = (p) => (p.sale_price != null && p.sale_price < p.price ? p.sale_price : p.price);

// cfg comes from the "shipping" setting: free for all, flat for all, or flat until free_above
const shippingFor = (subtotal, cfg) => {
  if (subtotal === 0 || cfg.mode === "free") return 0;
  if (cfg.mode === "free_above" && subtotal >= cfg.free_above) return 0;
  return cfg.flat_rate;
};

// Returns { discount, label } or { error }
const applyCoupon = (coupon, subtotal) => {
  if (!coupon || !coupon.status) return { error: "Invalid coupon code" };
  if (coupon.expires_at && coupon.expires_at < new Date()) return { error: "This coupon has expired" };
  if (coupon.usage_limit && coupon.used_count >= coupon.usage_limit) return { error: "This coupon has reached its usage limit" };
  if (subtotal < (coupon.min_order || 0)) return { error: `Minimum order is ₹${coupon.min_order}` };

  let discount;
  if (coupon.type === "percent") {
    discount = (subtotal * coupon.value) / 100;
    if (coupon.max_discount) discount = Math.min(discount, coupon.max_discount);
  } else {
    discount = Math.min(coupon.value, subtotal);
  }
  const label = coupon.type === "percent" ? `${coupon.value}% off` : `₹${coupon.value} off`;
  return { discount: round(discount), label };
};

module.exports = { round, unitPrice, effectivePrice, shippingFor, applyCoupon };
