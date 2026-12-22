// Shiprocket API client (https://apiv2.shiprocket.in/v1/external).
// Login uses the API user (SHIPROCKET_API_USER / SHIPROCKET_API_SECRET). The token lasts 10 days: it is kept in memory and,
// encrypted with SHIPROCKET_TOKEN_KEY, in the "shiprocket_token" setting so restarts don't log in again.
const Setting = require("../models/Setting");
const logger = require("../config/logger");
const { outboundFetch } = require("./outbound");
const secretBox = require("./secretBox");

const BASE = "https://apiv2.shiprocket.in/v1/external";
const TIMEOUT_MS = 20000;
const TOKEN_KEY_ENV = "SHIPROCKET_TOKEN_KEY";
const TOKEN_SETTING = "shiprocket_token";
const HOUR = 60 * 60 * 1000;
const TOKEN_TTL_MS = 239 * HOUR; // Shiprocket: 240 hours
const RENEW_BEFORE_MS = 12 * HOUR;
const COURIER = "Shiprocket";

class ShiprocketError extends Error {
  constructor(message, { status = 0, retryable = false, body = null } = {}) {
    super(message);
    this.name = "ShiprocketError";
    this.status = status;
    this.retryable = retryable;
    this.body = body;
  }
}

const configured = () => Boolean(process.env.SHIPROCKET_API_USER && process.env.SHIPROCKET_API_SECRET && process.env[TOKEN_KEY_ENV]);

// ---- token ----

let memo = null; // { token, expiresAt }
let loginPromise = null;
const fresh = (t) => t && t.expiresAt - Date.now() > RENEW_BEFORE_MS;

const login = async () => {
  let res;
  try {
    res = await outboundFetch(
      `${BASE}/auth/login`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: process.env.SHIPROCKET_API_USER, password: process.env.SHIPROCKET_API_SECRET }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      { provider: "shiprocket", op: "login" }
    );
  } catch (err) {
    throw new ShiprocketError("Couldn't reach Shiprocket. Try again in a moment.", { retryable: true });
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || typeof json.token !== "string") {
    logger.error({ status: res.status }, "Shiprocket login failed");
    throw new ShiprocketError("Shiprocket login failed: check SHIPROCKET_API_USER and SHIPROCKET_API_SECRET", { status: res.status });
  }
  const t = { token: json.token, expiresAt: Date.now() + TOKEN_TTL_MS };
  await Setting.updateOne(
    { key: TOKEN_SETTING },
    { $set: { value: { box: secretBox.seal(t.token, TOKEN_KEY_ENV), expires_at: new Date(t.expiresAt) } } },
    { upsert: true }
  );
  logger.info("Shiprocket token renewed");
  return t;
};

const loadStored = async () => {
  const doc = await Setting.findOne({ key: TOKEN_SETTING }).lean();
  const v = doc?.value;
  if (!v?.box || !v.expires_at) return null;
  const token = secretBox.open(v.box, TOKEN_KEY_ENV);
  return token ? { token, expiresAt: new Date(v.expires_at).getTime() } : null;
};

const getToken = async () => {
  if (fresh(memo)) return memo.token;
  loginPromise ??= (async () => {
    const stored = await loadStored();
    memo = fresh(stored) ? stored : await login();
    return memo.token;
  })().finally(() => (loginPromise = null));
  return loginPromise;
};

const dropToken = async () => {
  memo = null;
  await Setting.deleteOne({ key: TOKEN_SETTING });
};

// ---- requests ----

const errorMessage = (json) => {
  if (json?.errors && typeof json.errors === "object") {
    const first = Object.values(json.errors).flat()[0];
    if (first) return String(first);
  }
  return String(json?.message || "Shiprocket rejected the request");
};

const request = async (method, path, { query, body } = {}, retried = false) => {
  if (!configured()) throw new ShiprocketError("Shiprocket is not configured on the server");
  const url = `${BASE}${path}${query ? `?${new URLSearchParams(query)}` : ""}`;
  let res;
  try {
    res = await outboundFetch(
      url,
      {
        method,
        headers: { Authorization: `Bearer ${await getToken()}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      { provider: "shiprocket" }
    );
  } catch (err) {
    if (err instanceof ShiprocketError) throw err;
    throw new ShiprocketError("Couldn't reach Shiprocket. Try again in a moment.", { retryable: true });
  }
  if (res.status === 401 && !retried) {
    await dropToken();
    return request(method, path, { query, body }, true);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    logger.warn({ status: res.status, path, message: json?.message }, "Shiprocket request failed");
    throw new ShiprocketError(errorMessage(json), { status: res.status, retryable: res.status >= 500 || res.status === 429, body: json });
  }
  return json;
};

// ---- pickup location ----

let pickupCache = null; // { at, location }

// The pickup address named SHIPROCKET_PICKUP_LOCATION, else the account's primary one
const pickupLocation = async () => {
  if (pickupCache && Date.now() - pickupCache.at < HOUR) return pickupCache.location;
  const json = await request("GET", "/settings/company/pickup");
  const all = json?.data?.shipping_address || [];
  const wanted = process.env.SHIPROCKET_PICKUP_LOCATION;
  const loc = (wanted && all.find((a) => a.pickup_location === wanted)) || all.find((a) => a.is_primary_location) || all[0];
  if (!loc) throw new ShiprocketError("No pickup address is set up in Shiprocket");
  const location = { name: loc.pickup_location, pincode: String(loc.pin_code), city: loc.city, email: loc.email };
  pickupCache = { at: Date.now(), location };
  return location;
};

// ---- serviceability ----

const num = (v) => (v === "" || v == null || !Number.isFinite(Number(v)) ? null : Number(v));

// Couriers that deliver from the pickup pincode to `pincode`, cheapest first
const serviceability = async ({ pincode, weight, cod, declaredValue, length, breadth, height }) => {
  const pickup = await pickupLocation();
  const query = { pickup_postcode: pickup.pincode, delivery_postcode: pincode, cod: cod ? 1 : 0, weight: String(weight) };
  if (declaredValue) query.declared_value = String(Math.round(declaredValue));
  for (const [k, v] of Object.entries({ length, breadth, height })) if (v) query[k] = String(v);
  let json;
  try {
    json = await request("GET", "/courier/serviceability/", { query });
  } catch (err) {
    // Shiprocket answers 404 when no courier serves the pincode
    if (err.status === 404) return { pickup, couriers: [], recommended: null };
    throw err;
  }
  const data = json?.data || {};
  const recommended = data.recommended_courier_company_id ?? null;
  const couriers = (data.available_courier_companies || [])
    .map((c) => ({
      id: c.courier_company_id,
      name: c.courier_name,
      rate: num(c.rate) ?? num(c.freight_charge),
      cod: Number(c.cod) === 1,
      days: num(c.estimated_delivery_days),
      etd: c.etd || null,
      rating: num(c.rating),
      surface: Boolean(c.is_surface),
      recommended: c.courier_company_id === recommended,
    }))
    .sort((a, b) => (a.rate ?? Infinity) - (b.rate ?? Infinity));
  return { pickup, couriers, recommended };
};

// ---- orders, AWB, pickup, cancel ----

const pad = (n) => String(n).padStart(2, "0");
const istDateTime = (d) => {
  const t = new Date(new Date(d).getTime() + 330 * 60 * 1000);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())} ${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`;
};

// Creates the Shiprocket order for one of our orders. pkg: { weight (kg), length, breadth, height (cm) }
const createOrder = async (order, pkg, { reference } = {}) => {
  const pickup = await pickupLocation();
  const [first, ...rest] = String(order.customer_name || "").trim().split(/\s+/);
  const body = {
    order_id: reference || order.order_number,
    order_date: istDateTime(order.created_at || Date.now()),
    pickup_location: pickup.name,
    billing_customer_name: first || "Customer",
    billing_last_name: rest.join(" "),
    billing_address: order.address,
    billing_city: order.city,
    billing_pincode: order.pincode,
    billing_state: order.state,
    billing_country: "India",
    billing_email: order.email || pickup.email || "",
    billing_phone: order.phone,
    shipping_is_billing: true,
    order_items: order.items.map((i) => ({
      name: i.title,
      sku: String(i.product || i.title).slice(0, 50),
      units: i.qty,
      selling_price: i.unit_price ?? i.price,
      discount: 0,
      tax: 0,
    })),
    payment_method: order.payment_method === "cod" ? "COD" : "Prepaid",
    shipping_charges: order.shipping || 0,
    total_discount: order.discount || 0,
    sub_total: order.subtotal,
    length: pkg.length,
    breadth: pkg.breadth,
    height: pkg.height,
    weight: pkg.weight,
  };
  const json = await request("POST", "/orders/create/adhoc", { body });
  if (!json?.order_id || !json?.shipment_id) throw new ShiprocketError(errorMessage(json));
  return { srOrderId: json.order_id, shipmentId: json.shipment_id, reference: body.order_id };
};

const assignAwb = async (shipmentId, courierId) => {
  const json = await request("POST", "/courier/assign/awb", { body: { shipment_id: shipmentId, courier_id: courierId } });
  const data = json?.response?.data || {};
  if (json?.awb_assign_status !== 1 || !data.awb_code) {
    const why = data.awb_assign_error || json?.message || "The courier didn't assign an AWB";
    throw new ShiprocketError(String(why));
  }
  return {
    awb: String(data.awb_code),
    courierId: data.courier_company_id,
    courierName: data.courier_name,
    pickupScheduledAt: data.pickup_scheduled_date || null,
  };
};

const requestPickup = async (shipmentId) => {
  const json = await request("POST", "/courier/generate/pickup", { body: { shipment_id: [shipmentId] } });
  if (json?.pickup_status !== 1) throw new ShiprocketError(errorMessage(json?.response || json));
  return { scheduledAt: json.response?.pickup_scheduled_date || null, token: json.response?.pickup_token_number || null };
};

// Cancels the Shiprocket order and its shipment (the freight is credited back to the wallet)
const cancelOrder = (srOrderId) => request("POST", "/orders/cancel", { body: { ids: [srOrderId] } });

// ---- printable documents (each returns a PDF url; several shipments come back as one PDF) ----

const label = async (shipmentIds) => {
  const json = await request("POST", "/courier/generate/label", { body: { shipment_id: [].concat(shipmentIds) } });
  if (!json?.label_url) throw new ShiprocketError(errorMessage(json));
  return json.label_url;
};

const invoice = async (srOrderIds) => {
  const json = await request("POST", "/orders/print/invoice", { body: { ids: [].concat(srOrderIds) } });
  if (!json?.invoice_url) throw new ShiprocketError(errorMessage(json));
  return json.invoice_url;
};

// A manifest is generated once per shipment; after that Shiprocket only prints it again
const manifest = async (shipments) => {
  const orderIds = shipments.map((s) => s.srOrderId);
  const reprint = async () => {
    const json = await request("POST", "/manifests/print", { body: { order_ids: orderIds } });
    if (!json?.manifest_url) throw new ShiprocketError("Shiprocket couldn't print the manifest");
    return json.manifest_url;
  };
  try {
    const json = await request("POST", "/manifests/generate", { body: { shipment_id: shipments.map((s) => s.shipmentId) } });
    if (json?.manifest_url && shipments.length === 1) return json.manifest_url;
    if (!json?.manifest_url) throw new ShiprocketError(errorMessage(json));
    return await reprint();
  } catch (err) {
    const done = err instanceof ShiprocketError ? err.body?.already_manifested_shipment_ids : null;
    if (!Array.isArray(done)) throw err;
    const fresh = shipments.filter((s) => !done.map(String).includes(String(s.shipmentId)));
    if (fresh.length) await request("POST", "/manifests/generate", { body: { shipment_id: fresh.map((s) => s.shipmentId) } });
    return reprint();
  }
};

// ---- tracking ----

const isDelivered = (s) => /\bdelivered\b/i.test(s) && !/\b(un|not\s+)delivered\b/i.test(s) && !/\brto\b/i.test(s);
const isReturned = (s) => /\b(rto|return(ed)?)\b/i.test(s);

// Tracking in the same shape services/shipping.js stores for every courier; events oldest first
const track = async (awb) => {
  const json = await request("GET", `/courier/track/awb/${encodeURIComponent(awb)}`);
  const t = json?.tracking_data || {};
  const st = (t.shipment_track || [])[0] || {};
  const activities = t.shipment_track_activities || [];
  if (!activities.length && !st.current_status) {
    return { found: false, message: String(t.error || "").replace(/\s+/g, " ").trim(), etd: t.etd || st.edd || null };
  }
  const status = st.current_status || activities[0]?.["sr-status-label"] || "";
  const events = activities
    .map((a) => {
      const [date = "", time = ""] = String(a.date || "").split(" ");
      return { kind: a["sr-status-label"] || a.status || "", date, time, description: a.activity || "", location: a.location || "" };
    })
    .reverse();
  return {
    found: true,
    status,
    from: st.origin || "",
    to: st.destination || "",
    consignee: st.consignee_name || "",
    booked_on: st.pickup_date || "",
    etd: t.etd || st.edd || null,
    delivered: Number(t.shipment_status) === 7 || isDelivered(status),
    returned: isReturned(status),
    events,
  };
};

module.exports = {
  COURIER,
  ShiprocketError,
  configured,
  pickupLocation,
  serviceability,
  createOrder,
  assignAwb,
  requestPickup,
  cancelOrder,
  label,
  invoice,
  manifest,
  track,
};
