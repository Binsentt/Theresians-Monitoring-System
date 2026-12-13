'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { inspectUploadFileForDeletion } = require('./uploadFileSafety');
const { extractPptxTextFromParts, readPptxParts, validateLessonDocumentStructure } = require('./lessonTextExtraction');

const MAX_STORED_FILE_BYTES = 30 * 1024 * 1024;
const CONTENT_TYPES = Object.freeze({
  '.pdf': 'application/pdf',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.json': 'application/json',
  '.csv': 'text/csv',
});
const CONTENT_TYPE_ALIASES = Object.freeze({
  '.json': Object.freeze(['text/json']),
  '.csv': Object.freeze(['application/csv', 'application/vnd.ms-excel']),
});
const OFFICE_TYPES = new Set(['.pptx', '.docx']);

const failure = (code, message) => ({ ok: false, code, message });

const sanitizeDownloadFileName = (value) => {
  const basename = String(value || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .slice(0, 180);
  return basename && basename !== '.' && basename !== '..' ? basename : '';
};

const isSupportedFileType = (fileType, extension) => {
  if (fileType === 'lesson') return ['.pdf', '.pptx', '.docx'].includes(extension);
  if (fileType === 'fixed_questions') return ['.pdf', '.docx', '.json', '.csv'].includes(extension);
  return false;
};

const hasPdfSignature = (bytes) => (
  bytes.length >= 10
  && bytes.subarray(0, 5).toString('ascii') === '%PDF-'
  && /%%EOF/.test(bytes.subarray(Math.max(0, bytes.length - 4096)).toString('latin1'))
);

const hasZipSignature = (bytes) => bytes.length >= 4
  && bytes[0] === 0x50
  && bytes[1] === 0x4b
  && [0x03, 0x05, 0x07].includes(bytes[2])
  && [0x04, 0x06, 0x08].includes(bytes[3]);

const isUtf8Text = (bytes) => {
  if (bytes.includes(0)) return false;
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes);
};

async function validateDownloadDocument({
  fileName,
  fileType,
  mimeType,
  bytes,
  expectedSha256,
} = {}) {
  const safeName = sanitizeDownloadFileName(fileName);
  if (!safeName || !Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_STORED_FILE_BYTES) {
    return failure('SOURCE_FILE_INVALID', 'The stored source file is empty or exceeds the supported download size.');
  }

  const extension = path.extname(safeName).toLowerCase();
  const contentType = CONTENT_TYPES[extension];
  if (!contentType || !isSupportedFileType(String(fileType || '').trim().toLowerCase(), extension)) {
    return failure('SOURCE_FILE_INVALID', 'This stored file is not a supported Lesson or Fixed Question document.');
  }
  const storedMimeType = String(mimeType || '').trim().toLowerCase();
  const acceptedMimeTypes = new Set([contentType, ...(CONTENT_TYPE_ALIASES[extension] || [])]);
  if (storedMimeType && !acceptedMimeTypes.has(storedMimeType)) {
    return failure('SOURCE_FILE_INVALID', 'The stored file type does not match its document metadata.');
  }

  const file = { originalname: safeName, mimetype: contentType, buffer: bytes };
  if (extension === '.pdf' && !hasPdfSignature(bytes)) {
    return failure('SOURCE_FILE_INVALID', 'The stored PDF signature is invalid or the file is incomplete.');
  }
  if (OFFICE_TYPES.has(extension) && !hasZipSignature(bytes)) {
    return failure('SOURCE_FILE_INVALID', 'The stored Office document signature is invalid.');
  }
  if (extension === '.json') {
    try {
      if (!Array.isArray(JSON.parse(bytes.toString('utf8')))) throw new Error('invalid payload');
    } catch {
      return failure('SOURCE_FILE_INVALID', 'The stored JSON question file is invalid.');
    }
  }
  if (extension === '.csv' && !isUtf8Text(bytes)) {
    return failure('SOURCE_FILE_INVALID', 'The stored CSV question file is not valid UTF-8 text.');
  }

  try {
    if (extension === '.docx') await validateLessonDocumentStructure(file, bytes);
    if (extension === '.pptx') {
      // Reuse the bounded PPTX reader and validate OOXML relationships without
      // requiring readable text. Image-only presentations remain downloadable.
      const parts = await readPptxParts(bytes);
      extractPptxTextFromParts(parts, { requireReadableText: false });
    }
  } catch {
    return failure('SOURCE_FILE_INVALID', 'The stored document is incomplete or has an invalid Office structure.');
  }

  if (expectedSha256 !== undefined && expectedSha256 !== null && String(expectedSha256).trim()) {
    const expected = String(expectedSha256).trim().toLowerCase();
    const actual = crypto.createHash('sha256').update(bytes).digest('hex');
    if (!/^[a-f0-9]{64}$/.test(expected) || actual !== expected) {
      return failure('SOURCE_FILE_INTEGRITY_FAILED', 'The stored source file does not match its recorded integrity fingerprint.');
    }
  }

  return { ok: true, bytes, contentType, fileName: safeName };
}

function readUploadBytesSafely(fileUrl, uploadsRoot) {
  const inspected = inspectUploadFileForDeletion(fileUrl, uploadsRoot);
  if (inspected.state === 'missing') return failure('SOURCE_FILE_UNAVAILABLE', 'The stored source file is no longer available on this server. Re-upload the original source material.');
  if (inspected.state === 'not_local' || inspected.state === 'no_local_file') {
    return failure('SOURCE_FILE_UNAVAILABLE', 'This source is not stored in the managed upload directory. Re-upload the original source material.');
  }
  if (inspected.state !== 'retained') return failure('UNSAFE_UPLOAD_PATH', 'The stored source path could not be verified safely.');

  const encodedName = fileUrl.slice('/uploads/'.length);
  const root = path.resolve(uploadsRoot);
  const filePath = path.resolve(root, encodedName);
  let descriptor = null;
  try {
    const before = fs.lstatSync(filePath);
    if (before.size > MAX_STORED_FILE_BYTES) {
      return failure('SOURCE_FILE_TOO_LARGE', 'The stored source file exceeds the supported download size.');
    }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
      return failure('UNSAFE_UPLOAD_PATH', 'The stored source file could not be verified safely.');
    }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    descriptor = fs.openSync(filePath, flags);
    const opened = fs.fstatSync(descriptor);
    if (opened.size > MAX_STORED_FILE_BYTES) {
      return failure('SOURCE_FILE_TOO_LARGE', 'The stored source file exceeds the supported download size.');
    }
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino) {
      return failure('UNSAFE_UPLOAD_PATH', 'The stored source file changed while it was being verified.');
    }
    const chunks = [];
    const readBuffer = Buffer.allocUnsafe(64 * 1024);
    let totalBytes = 0;
    while (totalBytes <= MAX_STORED_FILE_BYTES) {
      const bytesToRead = Math.min(readBuffer.length, MAX_STORED_FILE_BYTES + 1 - totalBytes);
      const bytesRead = fs.readSync(descriptor, readBuffer, 0, bytesToRead, totalBytes);
      if (bytesRead === 0) break;
      chunks.push(Buffer.from(readBuffer.subarray(0, bytesRead)));
      totalBytes += bytesRead;
    }
    if (totalBytes > MAX_STORED_FILE_BYTES) {
      return failure('SOURCE_FILE_TOO_LARGE', 'The stored source file exceeds the supported download size.');
    }
    const bytes = Buffer.concat(chunks, totalBytes);
    const after = fs.fstatSync(descriptor);
    if (bytes.length !== after.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) {
      return failure('UNSAFE_UPLOAD_PATH', 'The stored source file changed while it was being read.');
    }
    return { ok: true, bytes };
  } catch (error) {
    if (error && error.code === 'ENOENT') return failure('SOURCE_FILE_UNAVAILABLE', 'The stored source file is no longer available on this server. Re-upload the original source material.');
    if (error && ['ELOOP', 'EACCES', 'EPERM'].includes(error.code)) return failure('UNSAFE_UPLOAD_PATH', 'The stored source file could not be verified safely.');
    return failure('SOURCE_FILE_UNAVAILABLE', 'The stored source file could not be read. Re-upload the original source material.');
  } finally {
    if (descriptor !== null) {
      try { fs.closeSync(descriptor); } catch {}
    }
  }
}

module.exports = {
  CONTENT_TYPES,
  MAX_STORED_FILE_BYTES,
  readUploadBytesSafely,
  sanitizeDownloadFileName,
  validateDownloadDocument,
};
