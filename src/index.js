const path = require("path");

// Hosts that start this file directly (no --env-file) still pick up a local .env; real env vars win
try {
  process.loadEnvFile(path.join(__dirname, "..", ".env"));
} catch {}

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
const connectDB = require("./config/db");
const logger = require("./config/logger");
const { redactUrl } = require("./utils/pii");
const { fail } = require("./utils/respond");
const { MAX_UPLOAD_MB } = require("./utils/images");

const app = express();

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
  const msg = "JWT_SECRET must be at least 32 random characters";
  if (process.env.NODE_ENV === "production") throw new Error(msg);
  logger.warn(msg);
}

// Requests arrive through the Next.js proxy on the same host; trust its X-Forwarded-For for req.ip
const trustProxy = process.env.TRUST_PROXY || "loopback";
app.set("trust proxy", /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);
app.disable("x-powered-by");

app.use(
  require("pino-http")({
    logger,
    autoLogging: { ignore: (req) => !req.url.startsWith("/api") },
    customLogLevel: (req, res, err) => (err || res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info"),
    customSuccessMessage: (req, res, time) => `${req.method} ${redactUrl(req.originalUrl)} ${res.statusCode} ${Math.round(time)}ms`,
    customErrorMessage: (req, res, err) => `${req.method} ${redactUrl(req.originalUrl)} ${res.statusCode} ${err.message}`,
    serializers: {
      req: (req) => ({ id: req.id, method: req.method, url: redactUrl(req.url), ip: req.remoteAddress }),
      res: (res) => ({ statusCode: res.statusCode }),
    },
  })
);
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
const allowedOrigins = new Set(String(process.env.CLIENT_URL || "").split(",").map((o) => o.trim()).filter(Boolean));
app.use(cors({ origin: [...allowedOrigins], credentials: true }));

// Reject cross-site state-changing requests (browsers always send Origin on these)
app.use((req, res, next) => {
  const origin = req.get("origin");
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && origin && !allowedOrigins.has(origin))
    return fail(res, 403, "Cross-site request blocked");
  next();
});

app.use(["/api/admin", "/api/auth", "/api/payments"], (req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

// The PhonePe webhook signature covers the exact bytes received, so keep them for that route
const keepRawWebhook = (req, res, buf) => {
  if (req.originalUrl.startsWith("/api/payments/phonepe/webhook")) req.rawBody = Buffer.from(buf);
};
app.use(express.json({ limit: "200kb", verify: keepRawWebhook }));
app.use(express.urlencoded({ extended: true, limit: "200kb", verify: keepRawWebhook }));
app.use(cookieParser());
app.use((req, res, next) => {
  req.body ??= {};
  next();
});
// Images are served by the R2 image Worker when configured; old /uploads/ links redirect there
const images = require("./utils/images");
if (images.REMOTE) app.use("/uploads", (req, res) => res.redirect(301, `${images.STORE_URL}${req.path}`));
else app.use("/uploads", express.static(path.join(__dirname, "..", "uploads")));

app.use("/api", require("./routes/public"));
app.use("/api/auth", require("./routes/customer"));
app.use("/api/payments", require("./routes/payments"));
app.use("/api/blogs", require("./routes/blogs"));
app.use("/api/events", require("./routes/events"));
app.use("/api/delivery", require("./routes/delivery"));
app.use("/api/shipping", require("./routes/shippingWebhook"));
app.use("/api/videos", require("./routes/publicVideos"));
app.use("/api/bulk-enquiries", require("./routes/publicBulkEnquiries"));
app.use("/api/admin", require("./middleware/adminAudit"));
app.use("/api/admin", require("./routes/auth"));
app.use("/api/admin/audit", require("./routes/audit"));
app.use("/api/admin/products", require("./routes/products"));
app.use("/api/admin/banners", require("./routes/banners"));
app.use("/api/admin/videos", require("./routes/videos"));
app.use("/api/admin/categories", require("./routes/categories"));
app.use("/api/admin/orders", require("./routes/orders"));
app.use("/api/admin/bulk-enquiries", require("./routes/bulkEnquiries"));
app.use("/api/admin/coupons", require("./routes/coupons"));
app.use("/api/admin/messages", require("./routes/messages"));
app.use("/api/admin/subscribers", require("./routes/subscribers"));
app.use("/api/admin/blogs", require("./routes/adminBlogs"));
app.use("/api/admin/settings", require("./routes/settings"));

app.use((req, res) => fail(res, 404, "Not found"));

app.use((err, req, res, next) => {
  if (err.code === "LIMIT_FILE_SIZE") return fail(res, 422, `Each image must be under ${MAX_UPLOAD_MB} MB`);
  if (err.name === "MulterError") return fail(res, 422, err.message);
  if (err.name === "ValidationError") return fail(res, 422, "Validation failed", err.errors);
  if (err.name === "CastError") return fail(res, 404, "Not found");
  if (err.code === 11000) return fail(res, 422, "Already exists", { [Object.keys(err.keyValue)[0]]: "Already exists" });
  req.log.error({ err }, err.message);
  fail(res, err.status || 500, err.status ? err.message : "Server error");
});

const port = process.env.PORT || 8000;
connectDB().then(() => {
  app.listen(port, () => logger.info(`API running on http://localhost:${port}`));
  require("./services/payments").startReconciler();
  require("./services/shipping").startTracker();
});
