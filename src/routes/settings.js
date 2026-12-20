const router = require("express").Router();
const auth = require("../middleware/auth");
const Setting = require("../models/Setting");
const { ok, fail } = require("../utils/respond");
const { getAnnouncement, validateAnnouncement, getShipping, validateShipping } = require("../utils/settings");

router.use(auth);

router.get("/announcement", async (req, res) => {
  ok(res, await getAnnouncement());
});

router.put("/announcement", async (req, res) => {
  const { value, errors } = validateAnnouncement(req.body);
  if (Object.keys(errors).length) return fail(res, 422, "Please check the form", errors);
  await Setting.updateOne({ key: "announcement" }, { $set: { value } }, { upsert: true });
  ok(res, value, {}, "Announcement saved");
});

router.get("/shipping", async (req, res) => {
  ok(res, await getShipping());
});

router.put("/shipping", async (req, res) => {
  const { value, errors } = validateShipping(req.body);
  if (Object.keys(errors).length) return fail(res, 422, "Please check the form", errors);
  await Setting.updateOne({ key: "shipping" }, { $set: { value } }, { upsert: true });
  ok(res, value, {}, "Delivery charges saved");
});

module.exports = router;
