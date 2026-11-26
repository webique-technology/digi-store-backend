// Adds small/medium versions to images uploaded before they were generated on upload. Originals are not touched.
const fs = require("fs");
const path = require("path");
const { UPLOAD_ROOT, VARIANTS, variantsOf, encodeVariants, writeVariants } = require("../src/utils/images");

const EXTS = [".jpg", ".jpeg", ".png", ".webp"];
const SUFFIXES = Object.values(VARIANTS).map((v) => v.suffix).filter(Boolean);

(async () => {
  const count = { created: 0, skipped: 0, failed: 0 };
  for (const entry of fs.readdirSync(UPLOAD_ROOT, { recursive: true })) {
    const relPath = entry.split(path.sep).join("/");
    const { name, ext } = path.parse(relPath);
    if (!EXTS.includes(ext.toLowerCase()) || SUFFIXES.some((s) => name.endsWith(s))) continue;
    if (variantsOf(relPath)) {
      count.skipped++;
      continue;
    }
    try {
      const input = await fs.promises.readFile(path.join(UPLOAD_ROOT, relPath));
      await writeVariants(relPath, await encodeVariants(input, ["small", "medium"]));
      count.created++;
    } catch (err) {
      console.error(`${relPath}: ${err.message}`);
      count.failed++;
    }
  }
  console.log(`Processed ${count.created} images, ${count.skipped} already done, ${count.failed} failed`);
})();
