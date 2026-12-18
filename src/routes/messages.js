const router = require("express").Router();
const auth = require("../middleware/auth");
const Message = require("../models/Message");
const { ok, fail } = require("../utils/respond");

router.use(auth);

router.get("/", async (req, res) => {
  ok(res, await Message.find().sort({ created_at: -1 }).limit(500));
});

router.patch("/:id", async (req, res) => {
  const message = await Message.findByIdAndUpdate(req.params.id, { is_read: Boolean(req.body.is_read) }, { returnDocument: "after" });
  if (!message) return fail(res, 404, "Message not found");
  ok(res, message);
});

router.delete("/:id", async (req, res) => {
  const message = await Message.findByIdAndDelete(req.params.id);
  if (!message) return fail(res, 404, "Message not found");
  ok(res, null, {}, "Message deleted");
});

module.exports = router;
