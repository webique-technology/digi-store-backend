const pino = require("pino");
const { maskEmail, maskPhone, redactText } = require("../utils/pii");

const isProd = process.env.NODE_ENV === "production";

const SECRET_PATHS = ["req.headers.cookie", "req.headers.authorization", 'res.headers["set-cookie"]'];
const PERSON_FIELDS = ["phone", "mobile", "email", "address", "password", "token", "otp"];

const censor = (value, path) => {
  const key = String(path[path.length - 1]).toLowerCase();
  if (key === "phone" || key === "mobile") return maskPhone(value);
  if (key === "email") return maskEmail(value);
  return "[Redacted]";
};

const errSerializer = (e) => {
  const s = pino.stdSerializers.err(e);
  if (s && typeof s === "object") {
    if (s.message) s.message = redactText(s.message);
    if (s.stack) s.stack = redactText(s.stack);
  }
  return s;
};

module.exports = pino({
  level: process.env.LOG_LEVEL || (isProd ? "info" : "debug"),
  redact: { paths: [...SECRET_PATHS, ...PERSON_FIELDS.flatMap((k) => [k, `*.${k}`])], censor },
  serializers: { err: errSerializer },
  // Phone numbers and emails inside log messages are masked too
  hooks: {
    logMethod(args, method) {
      method.apply(this, args.map((a) => (typeof a === "string" ? redactText(a) : a)));
    },
  },
  transport: isProd ? undefined : { target: "pino-pretty", options: { translateTime: "SYS:HH:MM:ss", ignore: "pid,hostname,req,res,responseTime" } },
});
