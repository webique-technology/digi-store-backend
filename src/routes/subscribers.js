const router = require("express").Router();
const auth = require("../middleware/auth");
const Subscriber = require("../models/Subscriber");
const { ok, fail } = require("../utils/respond");

router.use(auth);

router.get("/", async (req, res) => {
  ok(res, await Subscriber.find().sort({ createdAt: -1 }).limit(2000));
});

router.delete("/:id", async (req, res) => {
  const subscriber = await Subscriber.findByIdAndDelete(req.params.id);
  if (!subscriber) return fail(res, 404, "Subscriber not found");
  ok(res, null, {}, "Subscriber removed");
});

module.exports = router;
