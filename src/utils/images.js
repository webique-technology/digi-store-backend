const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const sharp = require("sharp");

const UPLOAD_ROOT = path.join(__dirname, "..", "..", "uploads");

// Keep in sync with frontend/lib/images.js
const MAX_UPLOAD_MB = 10;
const MAX_PIXELS = 50e6;
const FORMATS = ["jpeg", "png", "webp"];

// "large" is the path stored in the DB; the others are saved next to it as <name>-sm.webp and <name>-md.webp
const VARIANTS = {
  small: { suffix: "-sm", width: 480, maxKB: 80 },
  medium: { suffix: "-md", width: 960, maxKB: 200 },
  large: { suffix: "", width: 1920, maxKB: 500 },
};
const QUALITIES = [75, 62, 50];
const MIN_WIDTH = 160;

const invalid = (message) => Object.assign(new Error(message), { status: 422 });

// Absolute path of a stored upload, or null for external/public paths and anything outside uploads/
const resolveUpload = (relPath) => {
  if (!relPath || /^(\/|https?:)/.test(relPath)) return null;
  const full = path.resolve(UPLOAD_ROOT, relPath);
  return full.startsWith(UPLOAD_ROOT + path.sep) ? full : null;
};

const variantPath = (relPath, { suffix }) =>
  suffix ? `${relPath.slice(0, relPath.length - path.extname(relPath).length)}${suffix}.webp` : relPath;

const known = new Set();
const exists = (relPath) => {
  if (known.has(relPath)) return true;
  if (!fs.existsSync(resolveUpload(relPath))) return false;
  known.add(relPath);
  return true;
};

// { small, medium, large } paths, or null when the image has no generated versions
const variantsOf = (relPath) => {
  if (!resolveUpload(relPath)) return null;
  const paths = Object.fromEntries(Object.entries(VARIANTS).map(([name, v]) => [name, variantPath(relPath, v)]));
  return Object.values(paths).every(exists) ? paths : null;
};

const rawOf = ({ data, info: { width, height, channels } }) => sharp(data, { raw: { width, height, channels } });

// Lowers quality, then width, until the file fits its size budget
const encode = async (base, { width, maxKB }) => {
  const budget = maxKB * 1024;
  let w = Math.min(width, base.info.width);
  for (;;) {
    const resized = await rawOf(base).resize({ width: w }).raw().toBuffer({ resolveWithObject: true });
    let out;
    for (const quality of QUALITIES) {
      out = await rawOf(resized).webp({ quality }).toBuffer();
      if (out.length <= budget) return out;
    }
    if (w <= MIN_WIDTH) return out;
    w = Math.max(MIN_WIDTH, Math.round(w * Math.min(0.9, Math.sqrt(budget / out.length))));
  }
};

const encodeVariants = async (input, names = Object.keys(VARIANTS)) => {
  const maxWidth = VARIANTS.large.width;
  let base;
  try {
    const { format, width, height } = await sharp(input).metadata();
    if (!FORMATS.includes(format)) throw invalid("Only JPG, PNG or WebP images are allowed");
    if (width * height > MAX_PIXELS) throw invalid(`Image must be under ${MAX_PIXELS / 1e6} megapixels`);
    base = await sharp(input, { failOn: "error", limitInputPixels: MAX_PIXELS })
      .autoOrient()
      .resize({ width: maxWidth, height: maxWidth * 2, fit: "inside", withoutEnlargement: true })
      .toColourspace("srgb")
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch (err) {
    throw err.status ? err : invalid("File is not a valid image");
  }
  const out = {};
  for (const name of names) out[name] = await encode(base, VARIANTS[name]);
  return out;
};

const writeVariants = async (relPath, buffers) => {
  for (const [name, buffer] of Object.entries(buffers))
    await fs.promises.writeFile(resolveUpload(variantPath(relPath, VARIANTS[name])), buffer);
};

const removeFile = (relPath) => {
  if (!resolveUpload(relPath)) return;
  for (const v of Object.values(VARIANTS)) {
    const p = variantPath(relPath, v);
    known.delete(p);
    fs.unlink(resolveUpload(p), () => {});
  }
};

// Saves the three versions and returns the path to store in the DB
const saveImage = async (input, folder) => {
  const buffers = await encodeVariants(input);
  const relPath = `${folder}/${crypto.randomBytes(12).toString("hex")}.webp`;
  try {
    await writeVariants(relPath, buffers);
  } catch (err) {
    removeFile(relPath);
    throw err;
  }
  return relPath;
};

module.exports = { UPLOAD_ROOT, MAX_UPLOAD_MB, VARIANTS, variantsOf, encodeVariants, writeVariants, saveImage, removeFile };
