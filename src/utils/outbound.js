const mongoose = require("mongoose");
const logger = require("../config/logger");
const ExternalCall = require("../models/ExternalCall");
const { redactDeep, redactText, redactUrl } = require("./pii");

const MAX_STORED = 4000;

const parseBody = (body, contentType = "") => {
  if (body == null || body === "") return null;
  if (body instanceof URLSearchParams) return Object.fromEntries(body);
  if (typeof body !== "string") return `[binary${body.length != null ? ` ${body.length} bytes` : ""}]`;
  try {
    return JSON.parse(body);
  } catch {}
  if (/x-www-form-urlencoded/i.test(contentType)) return Object.fromEntries(new URLSearchParams(body));
  return body;
};

const stored = (v) => {
  if (v == null) return null;
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > MAX_STORED ? `${s.slice(0, MAX_STORED)}…` : s;
};

const record = (doc) => {
  if (mongoose.connection.readyState !== 1) return;
  ExternalCall.create(doc).catch((err) => logger.error({ err, provider: doc.provider }, "External call audit write failed"));
};

const headerOf = (headers, name) => {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) || "";
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key]) : "";
};

// fetch() for third-party APIs: every call is logged and stored with credentials and personal details masked.
// Request and response bodies are kept only for failed calls, to keep the collection small.
// secrets: values that appear in the URL (API keys, OTPs). response: false for replies that are themselves a credential.
const outboundFetch = async (url, init = {}, { provider, op = null, secrets = [], response = true } = {}) => {
  const started = Date.now();
  const method = String(init.method || "GET").toUpperCase();
  const base = { provider, op, method, url: redactUrl(url, secrets) };
  const requestBody = () => stored(redactDeep(parseBody(init.body, headerOf(init.headers, "content-type"))));

  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    const error = redactText(String(err?.message || err));
    logger.warn({ provider, op }, `${provider} ${method} ${base.url} failed after ${Date.now() - started}ms: ${error}`);
    record({ ...base, ok: false, duration_ms: Date.now() - started, error, request: requestBody() });
    throw err;
  }

  const duration = Date.now() - started;
  const line = `${provider} ${method} ${base.url} ${res.status} ${duration}ms`;
  if (res.ok) {
    logger.info({ provider, op }, line);
    record({ ...base, ok: true, status: res.status, duration_ms: duration });
    return res;
  }

  logger.warn({ provider, op }, line);
  const finish = (body) =>
    record({ ...base, ok: false, status: res.status, duration_ms: duration, request: requestBody(), response: body });

  const type = res.headers.get("content-type") || "";
  if (!response) finish("[not recorded]");
  else if (/json|text/i.test(type)) {
    res
      .clone()
      .text()
      .then((t) => finish(stored(redactDeep(parseBody(t, type)))))
      .catch(() => finish(null));
  } else finish(null);
  return res;
};

module.exports = { outboundFetch };
