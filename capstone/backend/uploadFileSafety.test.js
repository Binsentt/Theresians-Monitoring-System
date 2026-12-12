'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspectUploadFileForDeletion, buildPhysicalFileDisposition } = require('./uploadFileSafety');

function makeUploadsRoot(t) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pr66-upload-safety-'));
  const uploadsRoot = path.join(tempRoot, 'uploads');
  fs.mkdirSync(uploadsRoot);
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  return { tempRoot, uploadsRoot };
}

test('rejects traversal, absolute paths, schemes, encoded separators, and nested paths', (t) => {
  const { uploadsRoot } = makeUploadsRoot(t);
  for (const unsafe of [
    '/uploads/../secret.txt',
    '/uploads/%2e%2e%2fsecret.txt',
    '/uploads/a%2fb.txt',
    '/uploads/subdir/file.txt',
    '/etc/passwd',
    'C:\\\\private\\\\file.txt',
    'file:///tmp/file.txt',
    'https://example.invalid/uploads/file.txt',
  ]) {
    const result = inspectUploadFileForDeletion(unsafe, uploadsRoot);
    assert.notEqual(result.state, 'retained', unsafe);
    assert.equal(result.physical_file_deleted, false, unsafe);
  }
});

test('retains a valid contained upload because concurrent record references are not excluded', (t) => {
  const { uploadsRoot } = makeUploadsRoot(t);
  const filePath = path.join(uploadsRoot, 'lesson-1.pdf');
  fs.writeFileSync(filePath, 'synthetic file');
  const result = inspectUploadFileForDeletion('/uploads/lesson-1.pdf', uploadsRoot);
  assert.equal(result.state, 'retained');
  assert.equal(result.reason_code, 'REFERENCE_RACE_GUARD_UNAVAILABLE');
  assert.equal(result.deletion_allowed, false);
  assert.equal(result.contained, true);
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'synthetic file');
});

test('two records sharing one physical path both retain the shared bytes', (t) => {
  const { uploadsRoot } = makeUploadsRoot(t);
  const filePath = path.join(uploadsRoot, 'shared-lesson.pdf');
  fs.writeFileSync(filePath, 'shared synthetic file');
  const first = buildPhysicalFileDisposition(101, '/uploads/shared-lesson.pdf', uploadsRoot);
  const second = buildPhysicalFileDisposition(202, '/uploads/shared-lesson.pdf', uploadsRoot);
  assert.equal(first.state, 'retained');
  assert.equal(second.state, 'retained');
  assert.equal(first.physical_file_deleted, false);
  assert.equal(second.physical_file_deleted, false);
  assert.equal(fs.existsSync(filePath), true);
});

test('does not follow or unlink a symlinked upload entry', (t) => {
  const { tempRoot, uploadsRoot } = makeUploadsRoot(t);
  const outsidePath = path.join(tempRoot, 'outside.pdf');
  fs.writeFileSync(outsidePath, 'outside content');
  const linkPath = path.join(uploadsRoot, 'linked.pdf');
  try {
    fs.symlinkSync(outsidePath, linkPath, 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(error.code)) {
      t.skip('host does not permit symlink creation');
      return;
    }
    throw error;
  }
  const result = inspectUploadFileForDeletion('/uploads/linked.pdf', uploadsRoot);
  assert.equal(result.state, 'unsafe_path');
  assert.equal(result.reason_code, 'UPLOAD_SYMLINK_REJECTED');
  assert.equal(fs.readFileSync(outsidePath, 'utf8'), 'outside content');
});

test('rejects an uploads root that is itself a symlink or filesystem alias', (t) => {
  const { tempRoot, uploadsRoot } = makeUploadsRoot(t);
  const aliasRoot = path.join(tempRoot, 'uploads-alias');
  try {
    fs.symlinkSync(uploadsRoot, aliasRoot, 'junction');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(error.code)) {
      t.skip('host does not permit symlink creation');
      return;
    }
    throw error;
  }
  const result = inspectUploadFileForDeletion('/uploads/lesson.pdf', aliasRoot);
  assert.equal(result.state, 'unsafe_path');
  assert.equal(result.reason_code, 'UNSAFE_UPLOADS_ROOT');
});

test('rejects hard-linked filesystem aliases', (t) => {
  const { tempRoot, uploadsRoot } = makeUploadsRoot(t);
  const filePath = path.join(uploadsRoot, 'lesson.pdf');
  const aliasPath = path.join(tempRoot, 'lesson-alias.pdf');
  fs.writeFileSync(filePath, 'synthetic file');
  try {
    fs.linkSync(filePath, aliasPath);
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS', 'EXDEV'].includes(error.code)) {
      t.skip('host does not permit hard-link creation');
      return;
    }
    throw error;
  }
  const result = inspectUploadFileForDeletion('/uploads/lesson.pdf', uploadsRoot);
  assert.equal(result.state, 'unsafe_path');
  assert.equal(result.reason_code, 'UPLOAD_FILESYSTEM_ALIAS_REJECTED');
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'synthetic file');
  assert.equal(fs.readFileSync(aliasPath, 'utf8'), 'synthetic file');
});

test('reports missing, unsafe, and non-local references without paths', (t) => {
  const { uploadsRoot } = makeUploadsRoot(t);
  const missing = buildPhysicalFileDisposition(303, '/uploads/missing.pdf', uploadsRoot);
  const unsafe = buildPhysicalFileDisposition(304, '/uploads/../secret.pdf', uploadsRoot);
  const nonLocal = buildPhysicalFileDisposition(305, 'https://example.invalid/source.pdf', uploadsRoot);
  assert.deepEqual(missing, {
    file_id: 303,
    state: 'missing',
    reason_code: 'UPLOAD_FILE_NOT_FOUND',
    physical_file_deleted: false,
  });
  assert.equal(unsafe.state, 'unsafe_path');
  assert.equal(nonLocal.state, 'not_local');
  assert.equal(JSON.stringify([missing, unsafe, nonLocal]).includes('secret.pdf'), false);
});
