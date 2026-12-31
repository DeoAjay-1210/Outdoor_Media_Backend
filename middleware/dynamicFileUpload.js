const multer = require("multer");
const multerS3 = require("multer-s3");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { GetObjectCommand } = require("@aws-sdk/client-s3");
const spacesClient = require("../config/spaces");

// ─────────────────────────────────────────────────────────────
// CONFIGURATION
// ─────────────────────────────────────────────────────────────
const BUCKET_NAME   = process.env.DO_SPACES_BUCKET    || "adinn-space";
const CDN_BASE_URL =  process.env.DO_SPACES_CDN_BASE || "https://adinn-space.sgp1.cdn..digitaloceanspaces.com";
const STORAGE_TYPE  = process.env.STORAGE_TYPE        || "local";
const LOCAL_BASE_URL = process.env.LOCAL_BASE_URL     || "http://localhost:5000";
const LOCAL_UPLOAD_PATH = process.env.LOCAL_UPLOAD_PATH || "public";
const OUTDOORMEDIA_FOLDER = "Rental-OOH";  // base folder for spaces

// ─────────────────────────────────────────────────────────────
// MIME TYPE
// ─────────────────────────────────────────────────────────────
const getMimeType = (fileName) => {
  const ext = path.extname(fileName).toLowerCase();
  const mimeTypes = {
    ".jpg"  : "image/jpeg",
    ".jpeg" : "image/jpeg",
    ".png"  : "image/png",
    ".gif"  : "image/gif",
    ".webp" : "image/webp",
    ".svg"  : "image/svg+xml",
    ".mp3"  : "audio/mpeg",
    ".wav"  : "audio/wav",
    ".ogg"  : "audio/ogg",
    ".aac"  : "audio/aac",
    ".m4a"  : "audio/mp4",
    ".mp4"  : "audio/mp4",
    ".pdf"  : "application/pdf",
    ".xls"  : "application/vnd.ms-excel",
    ".xlsx" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".doc"  : "application/msword",
    ".docx" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".txt"  : "text/plain",
  };
  return mimeTypes[ext] || "application/octet-stream";
};

// ─────────────────────────────────────────────────────────────
// FILE CATEGORY
// ─────────────────────────────────────────────────────────────
const getFileCategory = (mimeType) => {
  if (mimeType.startsWith("image/"))  return "image";
  if (mimeType.startsWith("audio/"))  return "audio";
  if (mimeType === "application/pdf") return "pdf";
  if (mimeType.includes("excel") || mimeType.includes("spreadsheet")) return "excel";
  if (mimeType.includes("word")  || mimeType.includes("document"))    return "word";
  return "other";
};
const IST_OFFSET_MS = 330 * 60000; // 5h30m

const nowIST = () => new Date(Date.now() + IST_OFFSET_MS);
// ─────────────────────────────────────────────────────────────
// FACTORY — createUploader("folderName")
// ─────────────────────────────────────────────────────────────
// ✅ NEW — options.maxFileSizeMB: per-uploader file size limit (default 3 MB, as before)
// options.uniqueNames: two files of one request with the same name never overwrite each other
const createUploader = (folderName, fieldFolderMap = {}, options = {}) => {  // ✅ added fieldFolderMap
  const maxFileSizeMB = Number(options.maxFileSizeMB) > 0 ? Number(options.maxFileSizeMB) : 3;

  const stamp = () => (options.uniqueNames ? `${Date.now()}-${crypto.randomBytes(4).toString("hex")}` : Date.now());

  const SPACES_KEY_PREFIX = `${OUTDOORMEDIA_FOLDER}/${folderName}`;
  const LOCAL_FOLDER_PATH = path.join(process.cwd(), LOCAL_UPLOAD_PATH, folderName);

  // ── Ensure local folder exists ──────────────────────────
  if (STORAGE_TYPE === "local") {
    if (!fs.existsSync(LOCAL_FOLDER_PATH)) {
      fs.mkdirSync(LOCAL_FOLDER_PATH, { recursive: true });
      console.log(`Created upload folder: ${LOCAL_FOLDER_PATH}`);
    }

    // ✅ Also pre-create any custom folders from fieldFolderMap
    Object.values(fieldFolderMap).forEach((customFolder) => {
      const customPath = path.join(process.cwd(), LOCAL_UPLOAD_PATH, customFolder);
      if (!fs.existsSync(customPath)) {
        fs.mkdirSync(customPath, { recursive: true });
        console.log(`Created upload folder: ${customPath}`);
      }
    });
  }

  const ALLOWED_EXTENSIONS = new Set([
    ".pdf", ".jpg", ".jpeg", ".png", ".gif", ".webp",
    ".doc", ".docx", ".txt", ".rtf", ".xls", ".xlsx", ".csv", ".ppt", ".pptx",
    ".mp3"
  ]);

  const fileFilter = (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_EXTENSIONS.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error("Invalid file type. Allowed: PDFs, Images, Documents, and Audio files only."));
    }
  };

  // ── Local storage engine ─────────────────────────────────
  const localStorageEngine = multer.diskStorage({
    destination: (req, file, cb) => {
      // ✅ Extract base fieldname for indexed fields like entries[0][invoice]
      const baseFieldname = file.fieldname.includes("[")
        ? file.fieldname.split("[").pop().split("]")[0]
        : file.fieldname;

      // ✅ Use custom folder if field is in fieldFolderMap, else use default
      const resolvedFolder = fieldFolderMap[baseFieldname] ||
                            fieldFolderMap[file.fieldname] ||
                            (file.fieldname.includes("agreementPDF") ? "agreementPDF" : folderName);

      const resolvedPath = path.join(process.cwd(), LOCAL_UPLOAD_PATH, resolvedFolder);

      if (!fs.existsSync(resolvedPath)) {
        fs.mkdirSync(resolvedPath, { recursive: true });
      }
      cb(null, resolvedPath);
    },
    filename: (req, file, cb) => {
      const sanitized = file.originalname.replace(/[^a-zA-Z0-9.-]/g, "_");
      cb(null, `${stamp()}-${sanitized}`);
    },
  });

  // ── Spaces storage engine ────────────────────────────────
  const spacesStorageEngine = multerS3({
    s3: spacesClient,
    bucket: BUCKET_NAME,
    acl: "public-read",
    contentDisposition: "inline",
    contentType: (req, file, cb) => {
      cb(null, getMimeType(file.originalname));
    },
    metadata: (req, file, cb) => {
      cb(null, { fieldname: file.fieldname });
    },
    key: (req, file, cb) => {
      // ✅ Extract base fieldname for indexed fields like entries[0][invoice]
      const baseFieldname = file.fieldname.includes("[")
        ? file.fieldname.split("[").pop().split("]")[0]
        : file.fieldname;

      // ✅ Use custom spaces prefix if field is in fieldFolderMap, else use default
      const resolvedFolder = fieldFolderMap[baseFieldname] ||
                            fieldFolderMap[file.fieldname] ||
                            (file.fieldname.includes("agreementPDF") ? "agreementPDF" : folderName);

      const resolvedPrefix = `${OUTDOORMEDIA_FOLDER}/${resolvedFolder}`;

      const sanitized = file.originalname.replace(/[^a-zA-Z0-9.-]/g, "_");
      cb(null, `${resolvedPrefix}/${stamp()}-${sanitized}`);
    },
  });

  // ── Multer instance ──────────────────────────────────────
  const upload = multer({
    storage: STORAGE_TYPE === "space" ? spacesStorageEngine : localStorageEngine,
    fileFilter,
    limits: { fileSize: Math.floor(maxFileSizeMB * 1024 * 1024) }, // 3 MB limit unless options.maxFileSizeMB
  });

  // ✅ NEW — tells the global error handler this uploader's limit (for the message)
  const withLimit = (mw) => (req, res, next) => {
    req.uploadLimitMB = maxFileSizeMB;
    return mw(req, res, next);
  };
  const uploadWithLimit = {
    any: () => withLimit(upload.any()),
    fields: (f) => withLimit(upload.fields(f)),
    single: (n) => withLimit(upload.single(n)),
    array: (n, c) => withLimit(upload.array(n, c)),
    none: () => withLimit(upload.none()),
  };

  // ── Get file URL ─────────────────────────────────────────
  const getFileUrl = (file) => {
    if (STORAGE_TYPE === "space") {
      return `${CDN_BASE_URL}/${file.key}`;
    }
    // ✅ Resolve correct folder from key or fallback to folderName
    const resolvedFolder = file.destination
      ? path.basename(file.destination)  // local: extract folder from destination
      : folderName;
    return `${LOCAL_BASE_URL}/public/${resolvedFolder}/${file.filename}`;
  };

  // ── Get file buffer ──────────────────────────────────────
  const getFileBuffer = async (file) => {
    if (STORAGE_TYPE === "space") {
      const command = new GetObjectCommand({
        Bucket: BUCKET_NAME,
        Key: file.key,
      });
      const response = await spacesClient.send(command);
      const chunks = [];
      for await (const chunk of response.Body) {
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    }
    return fs.readFileSync(file.path);
  };

  // ── Process file → schema shape ──────────────────────────
  const processFile = (file) => {
    if (!file) return null;
    return {
      originalName : file.originalname,
      fileName     : file.filename || file.key?.split("/").pop(),
      filePath     : getFileUrl(file),              // 👈 correct folder URL
      mimeType     : file.mimetype,
      size         : file.size,
      fileType     : getFileCategory(file.mimetype),
      uploadedAt   : nowIST(),
    };
  };

  return {
    upload: uploadWithLimit, // multer middleware (any / fields / single / array / none)
    maxFileSizeMB,
    getFileUrl,     // get URL of file
    getFileBuffer,  // get buffer of file
    processFile,    // convert file → schema object
    SPACES_KEY_PREFIX,
    STORAGE_TYPE,
  };
};

// ─────────────────────────────────────────────────────────────
// EXPORTS
// ─────────────────────────────────────────────────────────────
module.exports = {
  createUploader,
  getFileCategory,
  getMimeType,
  CDN_BASE_URL,
};