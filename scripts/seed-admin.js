const mongoose = require("mongoose");
const connectDB = require("../src/config/db");
const Admin = require("../src/models/Admin");

(async () => {
  await connectDB();
  const { ADMIN_NAME, ADMIN_EMAIL, ADMIN_PHONE, ADMIN_PASSWORD } = process.env;

  const existing = await Admin.findOne({ $or: [{ email: ADMIN_EMAIL }, { phone: ADMIN_PHONE }] });
  if (existing) {
    console.log("Admin already exists:", existing.email || existing.phone);
  } else {
    await Admin.create({ name: ADMIN_NAME || "Admin", email: ADMIN_EMAIL, phone: ADMIN_PHONE, password: ADMIN_PASSWORD });
    console.log("Admin created:", ADMIN_EMAIL);
  }
  await mongoose.disconnect();
})();
