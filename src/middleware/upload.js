const fs = require("fs");
const path = require("path");
const multer = require("multer");
const { UPLOAD_ROOT, REMOTE, MAX_UPLOAD_MB, saveImage, removeFile } = require("../utils/images");

const CONCURRENCY = 4;
const TYPES = ["image/jpeg", "image/png", "image/webp"];

const parser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
  fileFilter: (req, file, cb) =>
    TYPES.includes(file.mimetype)
      ? cb(null, true)
      : cb(Object.assign(new Error("Only JPG, PNG or WebP images are allowed"), { status: 422 })),
});

// Sets relPath on every uploaded file: the path we store in the DB
const processFiles = (folder) => async (req, res, next) => {
  const files = req.file ? [req.file] : Object.values(req.files || {}).flat();
  for (let i = 0; i < files.length; i += CONCURRENCY) {
    // allSettled: every save must finish before we can clean up after a failed one
    const results = await Promise.allSettled(
      files.slice(i, i + CONCURRENCY).map(async (file) => {
        file.relPath = await saveImage(file.buffer, folder);
        delete file.buffer;
      })
    );
    const failed = results.find((r) => r.status === "rejected");
    if (failed) {
      files.forEach((f) => removeFile(f.relPath));
      throw failed.reason;
    }
  }
  next();
};

const upload = (folder) => {
  if (!REMOTE) fs.mkdirSync(path.join(UPLOAD_ROOT, folder), { recursive: true });
  const wrap = (method) => (...args) => [parser[method](...args), processFiles(folder)];
  return { single: wrap("single"), array: wrap("array"), fields: wrap("fields") };
};

module.exports = { upload, removeFile };
