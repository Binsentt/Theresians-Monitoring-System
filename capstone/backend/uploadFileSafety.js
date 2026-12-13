'use strict';

const fs = require('node:fs');
const path = require('node:path');

function safeResult(state, reasonCode, extra = {}) {
  return {
    state,
    reason_code: reasonCode,
    physical_file_deleted: false,
    deletion_allowed: false,
    ...extra,
  };
}

function isSamePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLocaleLowerCase('en-US') === b.toLocaleLowerCase('en-US') : a === b;
}

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' &&
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative);
}

function inspectUploadFileForDeletion(fileUrl, uploadsRoot = path.join(__dirname, 'uploads')) {
  if (typeof fileUrl !== 'string' || fileUrl.length === 0) {
    return safeResult('no_local_file', 'NO_LOCAL_UPLOAD_REFERENCE');
  }

  const prefix = '/uploads/';
  if (!fileUrl.startsWith(prefix)) {
    return safeResult('not_local', 'NOT_A_LOCAL_UPLOAD_REFERENCE');
  }

  const encodedName = fileUrl.slice(prefix.length);
  let decodedName;
  try {
    decodedName = decodeURIComponent(encodedName);
  } catch {
    return safeResult('unsafe_path', 'MALFORMED_UPLOAD_PATH');
  }

  if (
    !encodedName ||
    encodedName !== decodedName ||
    /[%/\\\0:?*|"<>#\x00-\x1f]/.test(encodedName) ||
    encodedName === '.' ||
    encodedName === '..' ||
    path.isAbsolute(encodedName) ||
    path.basename(encodedName) !== encodedName
  ) {
    return safeResult('unsafe_path', 'UNSAFE_UPLOAD_PATH_SHAPE');
  }

  const rootPath = path.resolve(uploadsRoot);
  let rootStat;
  let rootRealPath;
  try {
    rootStat = fs.lstatSync(rootPath);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return safeResult('unsafe_path', 'UNSAFE_UPLOADS_ROOT');
    }
    rootRealPath = fs.realpathSync.native(rootPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return safeResult('missing', 'UPLOADS_ROOT_NOT_FOUND');
    return safeResult('unsafe_path', 'UPLOADS_ROOT_UNVERIFIABLE');
  }

  if (!isSamePath(rootPath, rootRealPath)) {
    return safeResult('unsafe_path', 'UPLOADS_ROOT_ALIAS');
  }

  const candidatePath = path.resolve(rootPath, encodedName);
  if (!isContained(rootPath, candidatePath) || path.relative(rootPath, candidatePath) !== encodedName) {
    return safeResult('unsafe_path', 'UPLOAD_PATH_ESCAPES_ROOT');
  }

  let entryStat;
  let realPath;
  try {
    entryStat = fs.lstatSync(candidatePath);
    if (entryStat.isSymbolicLink()) return safeResult('unsafe_path', 'UPLOAD_SYMLINK_REJECTED');
    if (!entryStat.isFile()) return safeResult('unsafe_path', 'UPLOAD_NOT_REGULAR_FILE');
    if (entryStat.nlink !== 1) return safeResult('unsafe_path', 'UPLOAD_FILESYSTEM_ALIAS_REJECTED');
    realPath = fs.realpathSync.native(candidatePath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return safeResult('missing', 'UPLOAD_FILE_NOT_FOUND');
    return safeResult('unsafe_path', 'UPLOAD_FILE_UNVERIFIABLE');
  }

  if (!isContained(rootRealPath, realPath)) {
    return safeResult('unsafe_path', 'UPLOAD_REALPATH_ESCAPES_ROOT');
  }
  if (!isSamePath(candidatePath, realPath)) {
    return safeResult('unsafe_path', 'UPLOAD_FILE_ALIAS_REJECTED');
  }

  // Filesystem inspection cannot exclude concurrent database references.
  return safeResult('retained', 'REFERENCE_RACE_GUARD_UNAVAILABLE', {
    contained: true,
    symlink_free: true,
    single_link: true,
  });
}

function buildPhysicalFileDisposition(fileId, fileUrl, uploadsRoot) {
  const assessment = inspectUploadFileForDeletion(fileUrl, uploadsRoot);
  return {
    file_id: Number(fileId),
    state: assessment.state,
    reason_code: assessment.reason_code,
    physical_file_deleted: false,
  };
}

module.exports = { inspectUploadFileForDeletion, buildPhysicalFileDisposition };
