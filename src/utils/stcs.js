// Shree Tirupati Courier Services (STCS) tracking client.
// With STCS_UID/STCS_PWD set it uses the token API (JSON, delivery proof images);
// otherwise it falls back to the open XML endpoint, which needs no login.
const { outboundFetch } = require("./outbound");

const BASE = (process.env.STCS_BASE_URL || "https://shreetirupaticourier.net").replace(/\/+$/, "");
const uid = process.env.STCS_UID || "";
const pwd = process.env.STCS_PWD || "";
const hasLogin = Boolean(uid && pwd);
const COURIER = "Shree Tirupati Courier";
const TIMEOUT_MS = 15000;
// Tokens last 3 hours; renew a quarter hour early
const TOKEN_TTL_MS = (3 * 60 - 15) * 60 * 1000;

class CourierError extends Error {
  constructor(message, { retryable = false } = {}) {
    super(message);
    this.name = "CourierError";
    this.retryable = retryable;
  }
}

const get = async (page, params) => {
  let res;
  try {
    // The token endpoint replies with the token itself, so its reply is not recorded
    res = await outboundFetch(
      `${BASE}/${page}?${new URLSearchParams(params)}`,
      { signal: AbortSignal.timeout(TIMEOUT_MS) },
      { provider: "stcs", op: page, response: page !== "STCS_Token.aspx" }
    );
  } catch (err) {
    throw new CourierError(`Courier request failed: ${err.message}`, { retryable: true });
  }
  if (!res.ok) throw new CourierError(`Courier returned HTTP ${res.status}`, { retryable: res.status >= 500 });
  return res.text();
};

const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    throw new CourierError("Courier sent an unreadable response", { retryable: true });
  }
};

const isUnauthorized = (s) => /UN-?AUTHORI[SZ]ED/i.test(s);

let token = null;
let tokenExpiresAt = 0;
let tokenPromise = null;

const fetchToken = async () => {
  const text = (await get("STCS_Token.aspx", { UID: uid, PWD: pwd })).trim();
  if (!text || isUnauthorized(text) || /[\s<]/.test(text)) throw new CourierError("Courier login failed: check STCS_UID and STCS_PWD");
  token = text;
  tokenExpiresAt = Date.now() + TOKEN_TTL_MS;
  return token;
};

const getToken = () => {
  if (token && Date.now() < tokenExpiresAt) return token;
  tokenPromise ??= fetchToken().finally(() => (tokenPromise = null));
  return tokenPromise;
};

// Calls a token API page, logging in again once if the token was rejected
const withToken = async (page, params, retried = false) => {
  const json = parseJson(await get(page, { Token: await getToken(), ...params }));
  if (isUnauthorized(json.OpStatus || "")) {
    token = null;
    if (!retried) return withToken(page, params, true);
    throw new CourierError("Courier rejected the API login");
  }
  return json;
};

const isDelivered = (s) => /\bdelivered\b/i.test(s) && !/\b(un|not\s+)delivered\b/i.test(s);
const isReturned = (s) => /\b(return|returned|rto)\b/i.test(s);

const finish = (t) => ({
  ...t,
  delivered: isDelivered(t.status) || t.events.some((e) => e.kind === "DRS" && isDelivered(e.description)),
  returned: isReturned(t.status) || t.events.some((e) => /return/i.test(e.kind)),
});

const trackJson = async (awb) => {
  const r = await withToken("STCS_Tracking.aspx", { AWBNo: awb });
  if (r.OpStatus !== "SUCCEED") return { found: false, message: String(r.OpStatus || "").replace(/^FAILED:\s*/i, "").replace(/\.+$/, "") };
  const loc = (r.LastLocation || [])[0];
  return finish({
    found: true,
    status: r.CurStatus || "",
    from: r.AWBFrom || "",
    to: r.AWBTo || "",
    consignee: r.ConsigneeNM || "",
    booked_on: [r.AWBDate, r.AWBTime].filter(Boolean).join(" "),
    events: (r.TrackData || []).map((e) => ({
      kind: e.OpType || "",
      date: e.OpDate || "",
      time: e.OpTime || "",
      description: e.Description || "",
      receiver: e.Receiver || "",
      image_id: e.ImageID || "",
    })),
    last_location: loc ? { branch: loc.BranchNM || "", address: loc.Address || "", contact: loc.ContactNo || "" } : null,
  });
};

const decodeXml = (s) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, "&");
const blocks = (xml, name) => [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].map((m) => m[1]);
const field = (xml, name) => decodeXml(blocks(xml, name)[0] || "").trim();

const JOBS = { IN: "In-Scan", OUT: "Out-Scan" };

const trackXml = async (awb) => {
  const xml = await get("STCS_API.aspx", { AWBno: awb });
  if (!xml.includes("<TrackingResult")) throw new CourierError("Courier sent an unreadable response", { retryable: true });
  const booking = blocks(xml, "BookingData")[0];
  const status = field(xml, "Status");
  if (!booking) return { found: false, message: status || "AWB No. Not Found" };
  return finish({
    found: true,
    status,
    from: field(booking, "FromCenter"),
    to: field(booking, "ToCenter"),
    consignee: field(booking, "ReceiverName"),
    booked_on: [field(booking, "BookingDate"), field(booking, "BookingTime")].filter(Boolean).join(" "),
    events: blocks(xml, "Transit").map((t) => {
      const job = field(t, "Job");
      return { kind: JOBS[job.toUpperCase()] || job, date: field(t, "TransitDate"), time: field(t, "TransitTime"), description: field(t, "Route"), receiver: "", image_id: "" };
    }),
    last_location: null,
  });
};

const track = (awb) => (hasLogin ? trackJson(awb) : trackXml(awb));

// Delivery proof / scan image as a JPEG buffer
const proofImage = async (imageId) => {
  if (!hasLogin) throw new CourierError("Delivery proof needs the courier API login (STCS_UID / STCS_PWD)");
  const r = await withToken("STCS_Image.aspx", { ID: imageId });
  if (r.OpStatus !== "SUCCEED" || !r.ImgData) throw new CourierError(r.ErrMSG || "Delivery proof is not available");
  return Buffer.from(r.ImgData, "base64");
};

module.exports = { COURIER, hasLogin, track, proofImage, CourierError };
