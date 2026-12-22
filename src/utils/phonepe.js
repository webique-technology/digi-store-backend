const crypto = require("crypto");
const logger = require("../config/logger");
const { outboundFetch } = require("./outbound");

const HOSTS = {
  UAT: {
    auth: "https://api-preprod.phonepe.com/apis/pg-sandbox/v1/oauth/token",
    pg: "https://api-preprod.phonepe.com/apis/pg-sandbox",
  },
  PROD: {
    auth: "https://api.phonepe.com/apis/identity-manager/v1/oauth/token",
    pg: "https://api.phonepe.com/apis/pg",
  },
};

const env = String(process.env.PHONEPE_ENV || "UAT").toUpperCase();
const hosts = HOSTS[env] || HOSTS.UAT;
const clientId = process.env.PHONEPE_CLIENT_ID || "";
const clientSecret = process.env.PHONEPE_CLIENT_SECRET || "";
const clientVersion = process.env.PHONEPE_CLIENT_VERSION || "1";
const webhookUser = process.env.PHONEPE_WEBHOOK_USERNAME || "";
const webhookPass = process.env.PHONEPE_WEBHOOK_PASSWORD || "";
const webhookSecret = process.env.PHONEPE_WEBHOOK_SECRET || "";
const webhookKeyId = process.env.PHONEPE_WEBHOOK_KEY_ID || "";

const enabled = Boolean(clientId && clientSecret);
const TIMEOUT_MS = 15000;

if (!HOSTS[env]) logger.warn(`PHONEPE_ENV "${env}" is not UAT or PROD; using UAT`);
if (process.env.NODE_ENV === "production" && enabled && env !== "PROD") logger.warn("PhonePe is running against the UAT sandbox in production");

class PhonePeError extends Error {
  constructor(message, { status = 0, code = "", retryable = false } = {}) {
    super(message);
    this.name = "PhonePeError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

let token = null;
let tokenExpiresAt = 0;
let tokenPromise = null;

const fetchToken = async () => {
  let res;
  try {
    res = await outboundFetch(
      hosts.auth,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({
          client_id: clientId,
          client_version: clientVersion,
          client_secret: clientSecret,
          grant_type: "client_credentials",
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      { provider: "phonepe", op: "auth" }
    );
  } catch (err) {
    throw new PhonePeError(`PhonePe auth request failed: ${err.message}`, { retryable: true });
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new PhonePeError("PhonePe auth failed", { status: res.status, code: json.code || json.errorCode || "", retryable: res.status >= 500 });
  }
  token = json.access_token;
  // expires_at is epoch seconds; refresh five minutes early
  const exp = Number(json.expires_at) * 1000;
  tokenExpiresAt = (Number.isFinite(exp) && exp > Date.now() ? exp : Date.now() + 30 * 60 * 1000) - 5 * 60 * 1000;
  return token;
};

const getToken = async (force = false) => {
  if (!force && token && Date.now() < tokenExpiresAt) return token;
  tokenPromise ??= fetchToken().finally(() => (tokenPromise = null));
  return tokenPromise;
};

const call = async (method, path, body, retried = false) => {
  if (!enabled) throw new PhonePeError("PhonePe is not configured");
  const auth = await getToken();
  let res;
  try {
    res = await outboundFetch(
      `${hosts.pg}${path}`,
      {
        method,
        headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `O-Bearer ${auth}` },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      { provider: "phonepe" }
    );
  } catch (err) {
    throw new PhonePeError(`PhonePe request failed: ${err.message}`, { retryable: true });
  }
  if (res.status === 401 && !retried) {
    await getToken(true);
    return call(method, path, body, true);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new PhonePeError(json.message || `PhonePe returned HTTP ${res.status}`, {
      status: res.status,
      code: json.code || "",
      retryable: res.status >= 500 || res.status === 429,
    });
  }
  return json;
};

const MERCHANT_ORDER_ID = /^[A-Za-z0-9_-]{1,63}$/;

const createPayment = ({ merchantOrderId, amountPaise, redirectUrl, expireAfter = 1200, metaInfo }) => {
  if (!MERCHANT_ORDER_ID.test(merchantOrderId)) throw new PhonePeError("Invalid merchantOrderId");
  if (!Number.isInteger(amountPaise) || amountPaise < 100) throw new PhonePeError("Amount must be at least 100 paise");
  return call("POST", "/checkout/v2/pay", {
    merchantOrderId,
    amount: amountPaise,
    expireAfter,
    ...(metaInfo ? { metaInfo } : {}),
    paymentFlow: {
      type: "PG_CHECKOUT",
      merchantUrls: { redirectUrl },
    },
  });
};

const getOrderStatus = (merchantOrderId) => {
  if (!MERCHANT_ORDER_ID.test(merchantOrderId)) throw new PhonePeError("Invalid merchantOrderId");
  return call("GET", `/checkout/v2/order/${encodeURIComponent(merchantOrderId)}/status?details=true&errorContext=true`);
};

const initiateRefund = ({ merchantRefundId, originalMerchantOrderId, amountPaise }) => {
  if (!MERCHANT_ORDER_ID.test(merchantRefundId) || !MERCHANT_ORDER_ID.test(originalMerchantOrderId)) throw new PhonePeError("Invalid refund or order id");
  if (!Number.isInteger(amountPaise) || amountPaise < 100) throw new PhonePeError("Refund must be at least 100 paise");
  return call("POST", "/payments/v2/refund", { merchantRefundId, originalMerchantOrderId, amount: amountPaise });
};

const getRefundStatus = (merchantRefundId) => {
  if (!MERCHANT_ORDER_ID.test(merchantRefundId)) throw new PhonePeError("Invalid refund id");
  return call("GET", `/payments/v2/refund/${encodeURIComponent(merchantRefundId)}/status`);
};

const sha256Hex = (s) => crypto.createHash("sha256").update(s).digest("hex");
const expectedWebhookAuth = webhookUser && webhookPass ? sha256Hex(`${webhookUser}:${webhookPass}`) : "";

const safeEqual = (x, y) => {
  const a = Buffer.from(x);
  const b = Buffer.from(y);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// SHA auth type: Authorization = SHA256(username:password); accept an optional scheme prefix
const verifyWebhookAuth = (header) => {
  if (!expectedWebhookAuth || typeof header !== "string") return false;
  return safeEqual(header.trim().split(/\s+/).pop().toLowerCase(), expectedWebhookAuth);
};

// HMAC auth type: signature over the raw body with the webhook's Checksum Secret Key. PhonePe's docs do not
// name the digest or encoding, so accept HMAC-SHA256/512 in hex or base64; every variant needs the secret.
const verifyWebhookHmac = (rawBody, keyId, signature) => {
  if (!webhookSecret || !Buffer.isBuffer(rawBody) || typeof signature !== "string" || !signature.trim()) return null;
  if (webhookKeyId && String(keyId || "").trim() !== webhookKeyId) return null;
  const sent = signature.trim();
  for (const algo of ["sha256", "sha512"]) {
    const digest = crypto.createHmac(algo, webhookSecret).update(rawBody).digest();
    if (safeEqual(sent.toLowerCase(), digest.toString("hex"))) return `${algo}/hex`;
    if (safeEqual(sent, digest.toString("base64"))) return `${algo}/base64`;
    if (safeEqual(sent, digest.toString("base64url"))) return `${algo}/base64url`;
  }
  return null;
};

// Returns { ok, mode, variant }. HMAC wins when its secret is configured.
const verifyWebhook = (req) => {
  if (webhookSecret) {
    const signature = req.get("x-phonepe-checksum-signature") || req.get("phonepe-checksum-signature");
    const variant = verifyWebhookHmac(req.rawBody, req.get("x-phonepe-checksum-key-id"), signature);
    return { ok: Boolean(variant), mode: "hmac", variant };
  }
  if (expectedWebhookAuth) return { ok: verifyWebhookAuth(req.get("authorization")), mode: "sha" };
  return { ok: false, mode: null };
};

module.exports = {
  enabled,
  env,
  webhookConfigured: Boolean(webhookSecret || expectedWebhookAuth),
  PhonePeError,
  createPayment,
  getOrderStatus,
  initiateRefund,
  getRefundStatus,
  verifyWebhookAuth,
  verifyWebhook,
};
