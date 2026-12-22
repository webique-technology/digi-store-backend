// Masks credentials and personal details before anything is logged or stored

const maskPhone = (v) => {
  const d = String(v || "").replace(/\D/g, "").slice(-10);
  return d ? `******${d.slice(-4)}` : null;
};

const maskEmail = (v) => {
  const [user, domain] = String(v || "").split("@");
  if (!domain) return v ? "***" : null;
  return `${user.slice(0, 1)}***@${domain}`;
};

const PHONE_RE = /(?<![\d*])(?:\+?91[\s-]?)?[6-9]\d{9}(?!\d)/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IS_EMAIL = /^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$/;
const IS_PHONE = /^\D*(\d\D*){10,13}$/;

// Keys whose values are credentials, and keys that hold a person's details
const SECRET_KEY = /pass|pwd|secret|token|api_?key|authorization|cookie|otp|signature|checksum|client_?id|^uid$/i;
const PERSON_KEY = /phone|mobile|email|address|landmark|(customer|billing|shipping|first|last|user|contact|consignee|receiver|^)_?name$/i;

const redactText = (s) =>
  typeof s === "string" ? s.replace(EMAIL_RE, (m) => maskEmail(m)).replace(PHONE_RE, (m) => maskPhone(m)) : s;

const maskValue = (v) => {
  if (v == null || typeof v === "object") return v == null ? v : "[redacted]";
  const s = String(v);
  if (IS_EMAIL.test(s)) return maskEmail(s);
  if (IS_PHONE.test(s)) return maskPhone(s);
  return "[redacted]";
};

const redactDeep = (v, depth = 0) => {
  if (typeof v === "string") return redactText(v);
  if (v == null || typeof v !== "object") return v;
  if (depth > 8) return "[…]";
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (SECRET_KEY.test(k)) out[k] = "***";
    else if (PERSON_KEY.test(k)) out[k] = maskValue(x);
    else out[k] = redactDeep(x, depth + 1);
  }
  return out;
};

const decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

// For display only: path segments equal to a known secret and credential query values become ***
const redactUrl = (raw, secrets = []) => {
  const hide = new Set(secrets.filter(Boolean).map(String));
  let u;
  try {
    u = new URL(String(raw), "http://relative");
  } catch {
    return redactText(String(raw));
  }
  const path = u.pathname
    .split("/")
    .map((seg) => (hide.has(decode(seg)) ? "***" : redactText(decode(seg))))
    .join("/");
  const query = [...u.searchParams]
    .map(([k, v]) => `${k}=${SECRET_KEY.test(k) || hide.has(v) ? "***" : PERSON_KEY.test(k) ? maskValue(v) : redactText(v)}`)
    .join("&");
  const origin = String(raw).startsWith("/") ? "" : u.origin;
  return `${origin}${path}${query ? `?${query}` : ""}`;
};

module.exports = { maskPhone, maskEmail, redactText, redactDeep, redactUrl };
