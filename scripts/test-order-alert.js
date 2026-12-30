// Emails one sample order alert: npm run test:order-alert
const path = require("path");
try {
  process.loadEnvFile(path.join(__dirname, "..", ".env"));
} catch {}
const alert = require("../src/services/orderAlert");

if (!alert.enabled) {
  console.error("Set EMAIL_ID and EMAIL_APP_PASSWORD in .env first");
  process.exit(1);
}

const order = {
  order_number: "TEST-ORDER",
  customer_name: "Test Customer",
  phone: "9000000000",
  email: "",
  address: "1 Test Street",
  city: "Pune",
  state: "Maharashtra",
  pincode: "411001",
  notes: "This is a test alert, not a real order",
  items: [{ title: "Sample Kandil", qty: 2, line_total: 998 }],
  subtotal: 998,
  discount: 0,
  shipping: 80,
  total: 1078,
  payment_status: "paid",
  created_at: new Date(),
};

alert.newOrder(order, String(process.env.CLIENT_URL || "").split(",")[0].trim()).then((sent) => {
  console.log(sent ? "Test alert sent" : "Test alert not sent, see the error above");
  process.exitCode = sent ? 0 : 1;
});
