// Copies every file under uploads/ to the R2 image store (skips files already there). Safe to run again.
const fs = require("fs");
const path = require("path");
try {
  process.loadEnvFile(path.join(__dirname, "..", ".env"));
} catch {}
const { UPLOAD_ROOT, REMOTE, STORE_URL } = require("../src/utils/images");

const CONCURRENCY = 6;

(async () => {
  if (!REMOTE) {
    console.error("Set IMAGE_STORE_URL and IMAGE_STORE_SECRET in .env first");
    process.exit(1);
  }
  const files = fs
    .readdirSync(UPLOAD_ROOT, { recursive: true })
    .map((p) => p.split(path.sep).join("/"))
    .filter((p) => /\.(webp|jpe?g|png)$/i.test(p) && fs.statSync(path.join(UPLOAD_ROOT, p)).isFile());

  const count = { uploaded: 0, skipped: 0, failed: 0 };
  const auth = { Authorization: `Bearer ${process.env.IMAGE_STORE_SECRET}` };
  const copy = async (rel) => {
    try {
      const head = await fetch(`${STORE_URL}/${rel}`, { method: "HEAD", signal: AbortSignal.timeout(30000) });
      if (head.ok) return count.skipped++;
      const body = await fs.promises.readFile(path.join(UPLOAD_ROOT, rel));
      const res = await fetch(`${STORE_URL}/${rel}`, {
        method: "PUT",
        body,
        headers: { ...auth, "Content-Length": String(body.length) },
        signal: AbortSignal.timeout(60000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      count.uploaded++;
    } catch (err) {
      console.error(`${rel}: ${err.message}`);
      count.failed++;
    }
  };

  for (let i = 0; i < files.length; i += CONCURRENCY) await Promise.all(files.slice(i, i + CONCURRENCY).map(copy));
  console.log(`${files.length} files: ${count.uploaded} uploaded, ${count.skipped} already there, ${count.failed} failed`);
  process.exit(count.failed ? 1 : 0);
})();
