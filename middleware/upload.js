const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const multer = require("multer");
const { mirrorToStorage } = require("../lib/storedFiles");
const { ensureStorageLayout } = require("../lib/fileDb/paths");
const { compressVideoFile, isVideoFile } = require("../lib/compressVideo");
const { compressImageFile, isImageFile } = require("../lib/compressImage");

ensureStorageLayout();

function uniqueUploadName(originalname) {
  const safe = String(originalname || "file")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  const rand = crypto.randomBytes(4).toString("hex");
  return `${Date.now()}-${rand}-${safe || "file"}`;
}

function diskStorage(rootDir, storageSubdir) {
  return {
    _handleFile(_req, file, cb) {
      fs.mkdirSync(rootDir, { recursive: true });
      // Unique name so 3 devices uploading the same filename at once never clash
      const filename = uniqueUploadName(file.originalname);
      const fullPath = path.join(rootDir, filename);
      const out = fs.createWriteStream(fullPath);
      file.stream.pipe(out);
      out.on("error", cb);
      out.on("finish", () => {
        const finishUpload = (finalPath, finalName, finalSize) => {
          try {
            mirrorToStorage(storageSubdir, finalName, finalPath);
          } catch (_e) {
            /* ignore mirror errors */
          }
          cb(null, {
            destination: rootDir,
            filename: finalName,
            path: finalPath,
            size: finalSize,
          });
        };

        // Auto-compress videos after upload (smaller file, near-same quality)
        if (isVideoFile(fullPath, file.mimetype)) {
          compressVideoFile(fullPath, { mimetype: file.mimetype })
            .then((result) => {
              finishUpload(result.path, result.filename, result.size || out.bytesWritten);
            })
            .catch(() => {
              finishUpload(fullPath, filename, out.bytesWritten);
            });
          return;
        }

        // Resize + WebP images (banners/products often arrive as 5–8MB PNGs)
        if (isImageFile(fullPath, file.mimetype)) {
          compressImageFile(fullPath, { mimetype: file.mimetype })
            .then((result) => {
              finishUpload(result.path, result.filename, result.size || out.bytesWritten);
            })
            .catch(() => {
              finishUpload(fullPath, filename, out.bytesWritten);
            });
          return;
        }

        finishUpload(fullPath, filename, out.bytesWritten);
      });
    },
    _removeFile(_req, file, cb) {
      if (file.path) fs.unlink(file.path, () => {});
      cb(null);
    },
  };
}

const uploadRoot = path.join(__dirname, "..", "uploads", "products");
fs.mkdirSync(uploadRoot, { recursive: true });
const storage = diskStorage(uploadRoot, "products");

function fileFilter(_req, file, cb) {
  if (!file.mimetype?.startsWith("image/")) {
    return cb(new Error("Only image uploads are allowed"));
  }
  cb(null, true);
}

const uploadProductImages = multer({
  storage,
  fileFilter,
  limits: { fileSize: 8 * 1024 * 1024, files: 12 },
});

const productVideoRoot = path.join(__dirname, "..", "uploads", "product-videos");
fs.mkdirSync(productVideoRoot, { recursive: true });
const productVideoStorage = diskStorage(productVideoRoot, "product-videos");

function productVideoFileFilter(_req, file, cb) {
  const name = String(file.originalname || "");
  const video = file.mimetype?.startsWith("video/") || /\.(mp4|webm|mov)$/i.test(name);
  if (!video) return cb(new Error("Only video uploads (MP4 / WebM / MOV) are allowed"));
  cb(null, true);
}

const bannerRoot = path.join(__dirname, "..", "uploads", "banners");
fs.mkdirSync(bannerRoot, { recursive: true });
const bannerStorage = diskStorage(bannerRoot, "banners");

function bannerFileFilter(_req, file, cb) {
  const name = String(file.originalname || "");
  const image = file.mimetype?.startsWith("image/") || /\.svg$/i.test(name);
  if (!image) return cb(new Error("Only image uploads are allowed"));
  cb(null, true);
}

const uploadBannerImage = multer({
  storage: bannerStorage,
  fileFilter: bannerFileFilter,
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
});

const uploadTestimonialImages = multer({
  storage: bannerStorage,
  fileFilter: bannerFileFilter,
  limits: { fileSize: 8 * 1024 * 1024, files: 20 },
});

const featuredRoot = path.join(__dirname, "..", "uploads", "featured");
fs.mkdirSync(featuredRoot, { recursive: true });
const featuredStorage = diskStorage(featuredRoot, "featured");

function featuredFileFilter(_req, file, cb) {
  const name = String(file.originalname || "");
  const image = file.mimetype?.startsWith("image/") || /\.svg$/i.test(name);
  const video = file.mimetype?.startsWith("video/") || /\.(mp4|webm|mov)$/i.test(name);
  if (!image && !video) return cb(new Error("Upload an image or a video"));
  cb(null, true);
}

// Higher upload ceiling — files are auto-compressed after save
const VIDEO_UPLOAD_MAX = 120 * 1024 * 1024; // 120 MB

const uploadFeaturedMedia = multer({
  storage: featuredStorage,
  fileFilter: featuredFileFilter,
  limits: { fileSize: VIDEO_UPLOAD_MAX, files: 2 },
});

const PRODUCT_VIDEO_MAX = 25 * 1024 * 1024; // 25 MB

const uploadProductVideos = multer({
  storage: productVideoStorage,
  fileFilter: productVideoFileFilter,
  limits: { fileSize: PRODUCT_VIDEO_MAX, files: 6 },
});

const reelsRoot = path.join(__dirname, "..", "uploads", "reels");
fs.mkdirSync(reelsRoot, { recursive: true });
const reelsStorage = diskStorage(reelsRoot, "reels");

const uploadReelsMedia = multer({
  storage: reelsStorage,
  fileFilter: featuredFileFilter,
  limits: { fileSize: VIDEO_UPLOAD_MAX, files: 5 },
});

const aboutRoot = path.join(__dirname, "..", "uploads", "about");
fs.mkdirSync(aboutRoot, { recursive: true });
const aboutStorage = diskStorage(aboutRoot, "about");

const uploadAboutMedia = multer({
  storage: aboutStorage,
  fileFilter: featuredFileFilter,
  limits: { fileSize: VIDEO_UPLOAD_MAX, files: 2 },
});

const blogsRoot = path.join(__dirname, "..", "uploads", "blogs");
fs.mkdirSync(blogsRoot, { recursive: true });
const blogsStorage = diskStorage(blogsRoot, "blogs");

const uploadBlogMedia = multer({
  storage: blogsStorage,
  fileFilter: featuredFileFilter,
  limits: { fileSize: VIDEO_UPLOAD_MAX, files: 20 },
});

const heroRoot = path.join(__dirname, "..", "uploads", "hero");
fs.mkdirSync(heroRoot, { recursive: true });
const heroStorage = diskStorage(heroRoot, "hero");

const uploadHeroMedia = multer({
  storage: heroStorage,
  fileFilter: featuredFileFilter,
  limits: { fileSize: VIDEO_UPLOAD_MAX, files: 2 },
});

const howRoot = path.join(__dirname, "..", "uploads", "how-abhimantrit");
fs.mkdirSync(howRoot, { recursive: true });
const howStorage = diskStorage(howRoot, "how-abhimantrit");

const uploadHowImage = multer({
  storage: howStorage,
  fileFilter: bannerFileFilter,
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
});

module.exports = {
  uploadProductImages,
  uploadProductVideos,
  productVideoRoot,
  uploadBannerImage,
  uploadTestimonialImages,
  uploadFeaturedMedia,
  uploadReelsMedia,
  uploadAboutMedia,
  uploadBlogMedia,
  uploadHeroMedia,
  uploadHowImage,
  uploadRoot,
  bannerRoot,
  featuredRoot,
  reelsRoot,
  aboutRoot,
  blogsRoot,
  heroRoot,
  howRoot,
};
