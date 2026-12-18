const dns = require("dns");
const mongoose = require("mongoose");
const logger = require("./logger");

// Node on some Windows setups can't resolve mongodb+srv records via the system resolver
if (process.env.DNS_SERVERS) dns.setServers(process.env.DNS_SERVERS.split(",").map((s) => s.trim()));

mongoose.set("toJSON", {
  virtuals: true,
  versionKey: false,
  transform: (doc, ret) => {
    delete ret._id;
    return ret;
  },
});

module.exports = async function connectDB() {
  try {
    logger.info("Connecting to MongoDB...");
    // Fail fast instead of the driver's 30s default: hosts like Hostinger require listen() within ~3s,
    // so a blocked Atlas IP should surface as a clear connection error, not a startup timeout
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 2500 });
    logger.info("MongoDB connected");
  } catch (err) {
    logger.fatal({ err }, "MongoDB connection failed");
    process.exit(1);
  }
};
