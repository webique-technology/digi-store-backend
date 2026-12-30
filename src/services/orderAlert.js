const nodemailer = require("nodemailer");
const logger = require("../config/logger");

const USER = String(process.env.EMAIL_ID || "").trim();
// Google shows app passwords in groups of four; the spaces are not part of the password
const PASS = String(process.env.EMAIL_APP_PASSWORD || "").replace(/\s+/g, "");
const TO = String(process.env.ADMIN_ORDER_MAIL_ID || USER).split(",").map((s) => s.trim()).filter(Boolean);
const RETRY_DELAYS_MS = [0, 5000, 30000];

const enabled = Boolean(USER && PASS && TO.length);

const transport = enabled
  ? nodemailer.createTransport({
      service: "gmail",
      auth: { user: USER, pass: PASS },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 20000,
    })
  : null;

const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const rupees = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

const buildMail = (order, siteUrl) => {
  const address = `${order.address}, ${order.city}, ${order.state} - ${order.pincode}`;
  const payment = order.payment_status === "paid" ? "Paid online" : "Cash on delivery";
  const placed = new Date(order.created_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
  const link = siteUrl ? `${siteUrl}/admin/orders` : "";

  const info = [
    ["Name", order.customer_name],
    ["Phone", order.phone],
    ["Email", order.email],
    ["Address", address],
    ["Payment", payment],
    ["Placed", placed],
    ["Notes", order.notes],
  ].filter(([, v]) => v);
  const totals = [
    ["Subtotal", rupees(order.subtotal)],
    order.discount ? [`Discount${order.coupon_code ? ` (${order.coupon_code})` : ""}`, `-${rupees(order.discount)}`] : null,
    ["Shipping", order.shipping ? rupees(order.shipping) : "Free"],
    ["Total", rupees(order.total)],
  ].filter(Boolean);

  const text = [
    `New order ${order.order_number}`,
    "",
    ...order.items.map((i) => `${i.qty} x ${i.title} - ${rupees(i.line_total)}`),
    "",
    ...totals.map(([k, v]) => `${k}: ${v}`),
    "",
    ...info.map(([k, v]) => `${k}: ${v}`),
    ...(link ? ["", link] : []),
  ].join("\n");

  const label = "font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#8a7d75;padding:0 0 8px";
  const line = "border-bottom:1px solid #f0eae5";
  const itemRows = order.items
    .map(
      (i) => `<tr><td style="padding:12px 12px 12px 0;${line}">${esc(i.title)}<br><span style="color:#8a7d75;font-size:13px">Qty ${esc(i.qty)}</span></td>
<td align="right" valign="top" style="padding:12px 0;${line};white-space:nowrap">${rupees(i.line_total)}</td></tr>`
    )
    .join("\n");
  const totalRows = totals
    .map(([k, v]) => {
      const css = k === "Total" ? "padding:10px 0 0;font-size:17px;font-weight:bold" : "padding:6px 0 0;color:#6b6b6b";
      return `<tr><td style="${css}">${esc(k)}</td><td align="right" style="${css}">${esc(v)}</td></tr>`;
    })
    .join("\n");
  const infoRows = info
    .map(([k, v]) => `<tr><td valign="top" width="90" style="padding:5px 12px 5px 0;color:#8a7d75">${esc(k)}</td><td style="padding:5px 0">${esc(v)}</td></tr>`)
    .join("\n");

  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#faf8f4">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#faf8f4"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #ebddd1;border-radius:10px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.45;color:#242424">
<tr><td style="background:#f2654d;border-radius:10px 10px 0 0;padding:20px 24px;color:#ffffff">
<div style="font-size:13px">Digi Art's Store</div>
<div style="font-size:22px;font-weight:bold;padding-top:2px">New order: ${rupees(order.total)}</div>
<div style="font-size:14px;padding-top:4px">${esc(order.order_number)} &middot; ${esc(payment)}</div>
</td></tr>
<tr><td style="padding:22px 24px 0"><div style="${label}">Items</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${itemRows}</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding-top:6px">${totalRows}</table></td></tr>
<tr><td style="padding:26px 24px 0"><div style="${label}">Customer</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${infoRows}</table></td></tr>
<tr><td style="padding:24px">${link ? `<a href="${esc(link)}" style="display:inline-block;background:#f2654d;color:#ffffff;font-weight:bold;padding:12px 22px;border-radius:6px;text-decoration:none">View in admin</a>` : ""}</td></tr>
</table></td></tr></table>
</body></html>`;

  return {
    from: { name: "Digi Arts Orders", address: USER },
    to: TO,
    subject: `New order ${order.order_number} - ${rupees(order.total)} (${payment})`,
    text,
    html,
  };
};

// Never throws: a mail problem must not affect the order
const newOrder = async (order, siteUrl) => {
  if (!enabled) return false;
  for (const [n, delay] of RETRY_DELAYS_MS.entries()) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    try {
      await transport.sendMail(buildMail(order, siteUrl));
      logger.info({ order: order.order_number }, "New order alert emailed");
      return true;
    } catch (err) {
      // EAUTH: a wrong app password will not fix itself
      if (err.code === "EAUTH" || n === RETRY_DELAYS_MS.length - 1) {
        logger.error({ order: order.order_number, code: err.code, reason: err.message }, "New order alert not sent");
        return false;
      }
    }
  }
};

module.exports = { enabled, newOrder, buildMail };
