import fs from "node:fs";
import path from "node:path";

export const MAX_ATTACHMENTS = 10;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

const MIME_BY_EXTENSION = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".log": "text/plain",
});

function createAttachmentError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function inferMimeType(filePath, { allowUnknown = false } = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw createAttachmentError("INVALID_ATTACHMENT", "Attachment path must be a non-empty string.");
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_BY_EXTENSION[ext];
  if (mime) return mime;
  if (allowUnknown) return "application/octet-stream";
  throw createAttachmentError(
    "UNSUPPORTED_ATTACHMENT_TYPE",
    `Unsupported attachment file type: ${ext || "(none)"}`
  );
}

function assertWithinBaseDir(baseDir, resolvedPath) {
  let realBase;
  let realTarget;
  try {
    realBase = fs.realpathSync(baseDir);
    realTarget = fs.realpathSync(resolvedPath);
  } catch (err) {
    throw createAttachmentError(
      "ATTACHMENT_NOT_FOUND",
      `Attachment path could not be resolved: ${resolvedPath} (${err.code || err.message})`
    );
  }
  const rel = path.relative(realBase, realTarget);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw createAttachmentError(
      "ATTACHMENT_OUTSIDE_WORKSPACE",
      `Attachment path escapes workspace directory "${realBase}": ${resolvedPath}`
    );
  }
  return realTarget;
}

export function prepareAttachments(
  filePaths,
  { baseDir = process.cwd(), allowUnknown = false, allowOutsideBase = false } = {}
) {
  if (filePaths === undefined || filePaths === null) return [];
  if (!Array.isArray(filePaths)) {
    throw createAttachmentError("INVALID_ATTACHMENTS", "Attachments must be an array of file paths.");
  }
  if (filePaths.length === 0) return [];
  if (filePaths.length > MAX_ATTACHMENTS) {
    throw createAttachmentError(
      "TOO_MANY_ATTACHMENTS",
      `Too many attachments (${filePaths.length} > max=${MAX_ATTACHMENTS}).`
    );
  }

  const prepared = [];
  for (const rawPath of filePaths) {
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      throw createAttachmentError("INVALID_ATTACHMENT", "Attachment path must be a non-empty string.");
    }
    const resolvedPath = path.resolve(baseDir, rawPath);
    let stat;
    try {
      stat = fs.lstatSync(resolvedPath);
    } catch (err) {
      throw createAttachmentError(
        "ATTACHMENT_NOT_FOUND",
        `Attachment file not found: ${resolvedPath} (${err.code || err.message})`
      );
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw createAttachmentError("INVALID_ATTACHMENT", `Attachment path is not a regular file: ${resolvedPath}`);
    }
    const finalPath = allowOutsideBase ? resolvedPath : assertWithinBaseDir(baseDir, resolvedPath);
    const mime = inferMimeType(finalPath, { allowUnknown });
    const maxBytes = mime.startsWith("image/") ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
    if (stat.size > maxBytes) {
      throw createAttachmentError(
        "ATTACHMENT_TOO_LARGE",
        `Attachment exceeds size limit (${stat.size} > max=${maxBytes}): ${finalPath}`
      );
    }
    prepared.push({
      ref: finalPath,
      fileName: path.basename(finalPath),
      mime,
      bytes: stat.size,
      sourceKind: "local_file",
    });
  }

  return prepared;
}
