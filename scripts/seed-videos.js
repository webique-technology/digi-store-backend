const mongoose = require("mongoose");
const connectDB = require("../src/config/db");
const Video = require("../src/models/Video");

const urls = [
  "https://www.youtube.com/shorts/5toAEF0rw98",
  "https://www.youtube.com/shorts/UE6IGCpXXOw",
  "https://www.youtube.com/shorts/7jWmUTK1zRU",
  "https://www.youtube.com/shorts/__HIbEMowZY",
  "https://www.youtube.com/shorts/KYzuLV4hCbM",
  "https://www.youtube.com/shorts/KAAQgaSSwTQ",
];

(async () => {
  await connectDB();
  if (await Video.exists({})) {
    console.log("Videos already exist, nothing added");
  } else {
    await Video.insertMany(urls.map((url, i) => ({ url, youtube_id: Video.parseYouTubeId(url), sort_order: i })));
    console.log(`Added ${urls.length} videos`);
  }
  await mongoose.disconnect();
})();
