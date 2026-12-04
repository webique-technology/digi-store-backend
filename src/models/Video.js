const mongoose = require("mongoose");

const ID_RE = /^[A-Za-z0-9_-]{11}$/;

const videoSchema = new mongoose.Schema(
  {
    url: { type: String, required: true },
    youtube_id: { type: String, required: true },
    title: { type: String, default: "" },
    product: { type: mongoose.Schema.Types.ObjectId, ref: "Product", default: null },
    sort_order: { type: Number, default: 0 },
    status: { type: Number, default: 1 },
  },
  { timestamps: true }
);

videoSchema.virtual("thumbnail").get(function () {
  return `https://i.ytimg.com/vi/${this.youtube_id}/hqdefault.jpg`;
});

// Accepts youtube.com/shorts|embed/ID, youtube.com/watch?v=ID, youtu.be/ID or a bare 11-char ID
videoSchema.statics.parseYouTubeId = function (input) {
  const s = String(input || "").trim();
  if (ID_RE.test(s)) return s;
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m)\./, "");
  const [, first, second] = u.pathname.split("/");
  let id = null;
  if (host === "youtu.be") id = first;
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (first === "watch") id = u.searchParams.get("v");
    else if (first === "shorts" || first === "embed") id = second;
  }
  return id && ID_RE.test(id) ? id : null;
};

module.exports = mongoose.model("Video", videoSchema);
