const pino = require("pino");

const isProd = process.env.NODE_ENV === "production";

module.exports = pino({
  level: process.env.LOG_LEVEL || (isProd ? "info" : "debug"),
  redact: ["req.headers.cookie", "req.headers.authorization", 'res.headers["set-cookie"]'],
  transport: isProd ? undefined : { target: "pino-pretty", options: { translateTime: "SYS:HH:MM:ss", ignore: "pid,hostname,req,res,responseTime" } },
});
