const router = require("express").Router();
const auth = require("../middleware/auth");
const BulkEnquiry = require("../models/BulkEnquiry");
const { STATUSES } = require("../models/BulkEnquiry");
const { ok, fail, paginate, pageMeta, escapeRegex } = require("../utils/respond");

router.use(auth);

router.get("/", async (req, res) => {
  const { page, limit, skip } = paginate(req.query, 100);
  const status = String(req.query.status || "");
  const q = String(req.query.q || "").trim();
  const base = {};
  if (q) {
    const rx = { $regex: escapeRegex(q), $options: "i" };
    base.$or = [{ name: rx }, { business_name: rx }, { phone: rx }, { email: rx }];
  }
  const filter = STATUSES.includes(status) ? { ...base, status } : base;

  const [rows, total, grouped] = await Promise.all([
    BulkEnquiry.find(filter).sort({ created_at: -1 }).skip(skip).limit(limit),
    BulkEnquiry.countDocuments(filter),
    BulkEnquiry.aggregate([{ $match: base }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
  ]);
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const g of grouped) counts[g._id] = g.n;
  counts.all = grouped.reduce((n, g) => n + g.n, 0);
  ok(res, rows, { ...pageMeta(total, page, limit), counts });
});

router.get("/:id", async (req, res) => {
  const enquiry = await BulkEnquiry.findById(req.params.id);
  if (!enquiry) return fail(res, 404, "Enquiry not found");
  ok(res, enquiry);
});

router.patch("/:id", async (req, res) => {
  const update = {};
  const errors = {};
  if (req.body.status !== undefined) {
    if (STATUSES.includes(req.body.status)) update.status = req.body.status;
    else errors.status = "Invalid status";
  }
  if (req.body.admin_notes !== undefined) {
    const notes = String(req.body.admin_notes ?? "").trim();
    if (notes.length > 5000) errors.admin_notes = "Notes must be under 5000 characters";
    else update.admin_notes = notes;
  }
  if (Object.keys(errors).length) return fail(res, 422, "Please check the form", errors);
  if (!Object.keys(update).length) return fail(res, 422, "Nothing to update");

  const enquiry = await BulkEnquiry.findByIdAndUpdate(req.params.id, update, { returnDocument: "after", runValidators: true });
  if (!enquiry) return fail(res, 404, "Enquiry not found");
  ok(res, enquiry, {}, "Enquiry updated");
});

router.delete("/:id", async (req, res) => {
  const enquiry = await BulkEnquiry.findByIdAndDelete(req.params.id);
  if (!enquiry) return fail(res, 404, "Enquiry not found");
  ok(res, null, {}, "Enquiry deleted");
});

module.exports = router;
