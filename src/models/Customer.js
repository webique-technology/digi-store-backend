const mongoose = require("mongoose");

const addressSchema = new mongoose.Schema({
  tag: { type: String, enum: ["Home", "Office", "Other"], default: "Home" },
  name: { type: String, required: true, trim: true },
  phone: { type: String, required: true },
  line1: { type: String, required: true, trim: true },
  city: { type: String, required: true, trim: true },
  state: { type: String, required: true, trim: true },
  pincode: { type: String, required: true },
  is_default: { type: Boolean, default: false },
});

const customerSchema = new mongoose.Schema(
  {
    phone: { type: String, required: true, unique: true },
    name: { type: String, default: "" },
    email: { type: String, default: "", lowercase: true, trim: true },
    addresses: { type: [addressSchema], default: [] },
  },
  { timestamps: true }
);

module.exports = mongoose.model("Customer", customerSchema);
