'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const zlib = require('node:zlib');
const path = require('node:path');
const { validateDownloadDocument, readUploadBytesSafely } = require('./learningFileDownload');
const { extractLessonText, validateLessonUploadFile } = require('./lessonTextExtraction');

const crc32 = (buffer) => {
  let crc = 0xFFFFFFFF;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xEDB88320 : 0);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
};

const createZip = (entries) => {
  let offset = 0;
  const localParts = [];
  const centralParts = [];
  for (const [name, value] of entries) {
    const fileName = Buffer.from(name);
    const content = Buffer.from(value);
    const compressed = zlib.deflateRawSync(content);
    const checksum = crc32(content);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034B50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(content.length, 22);
    localHeader.writeUInt16LE(fileName.length, 26);
    localParts.push(localHeader, fileName, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014B50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(content.length, 24);
    centralHeader.writeUInt16LE(fileName.length, 28);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, fileName);
    offset += localHeader.length + fileName.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054B50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
};

const createSyntheticPptx = (slideText = 'Fractions: 1/2 + 1/4 = 3/4') => createZip([
  ['[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>'],
  ['ppt/presentation.xml', '<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>'],
  ['ppt/_rels/presentation.xml.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>'],
  ['ppt/slides/slide1.xml', `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>${slideText ? `<p:sp><p:txBody><a:p><a:r><a:t>${slideText}</a:t></a:r></a:p></p:txBody></p:sp>` : ''}</p:spTree></p:cSld></p:sld>`],
]);

test('validates genuine PDF, PPTX, and DOCX document bytes for download', async () => {
  const cases = [
    {
      fileName: 'fixed-question-four-choice.pdf',
      fileType: 'fixed_questions',
      mimeType: 'application/pdf',
      filePath: path.join(__dirname, 'test-fixtures', 'fixed-question-four-choice.pdf'),
    },
    {
      fileName: 'qa-upload-minimal.pptx',
      fileType: 'lesson',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      bytes: createSyntheticPptx(),
    },
    {
      fileName: 'grade1-easy-basic-addition-set-b.docx',
      fileType: 'fixed_questions',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      filePath: path.join(__dirname, '..', 'docs', 'teacher-fixed-question-documents', 'grade1-easy-basic-addition-set-b.docx'),
    },
  ];

  for (const item of cases) {
    const bytes = item.bytes || fs.readFileSync(item.filePath);
    const result = await validateDownloadDocument({ ...item, bytes });
    assert.equal(result.ok, true, item.fileName);
    assert.equal(result.contentType, item.mimeType, item.fileName);
    assert.deepEqual(result.bytes, bytes, item.fileName);

    const reupload = {
      originalname: item.fileName,
      mimetype: item.mimeType,
      buffer: result.bytes,
    };
    assert.equal(validateLessonUploadFile(reupload, result.bytes.subarray(0, 8)), '', item.fileName);
    assert.ok((await extractLessonText(reupload)).length > 0, item.fileName);
  }
});

test('rejects HTML and JSON error bodies even when the filename claims to be a document', async () => {
  for (const bytes of [
    Buffer.from('<!doctype html><title>Application</title>'),
    Buffer.from('{"error":"file not found"}'),
  ]) {
    const result = await validateDownloadDocument({
      fileName: 'PPT FOR GRD 1.pptx',
      fileType: 'lesson',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      bytes,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'SOURCE_FILE_INVALID');
  }
});

test('accepts structurally valid image-only PPTX downloads without changing lesson text requirements', async () => {
  const bytes = createSyntheticPptx('');
  const result = await validateDownloadDocument({
    fileName: 'image-only-presentation.pptx',
    fileType: 'lesson',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    bytes,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.bytes, bytes);
  await assert.rejects(
    extractLessonText({
      originalname: 'image-only-presentation.pptx',
      mimetype: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      buffer: bytes,
    }),
    (error) => error.code === 'LESSON_TEXT_EMPTY',
  );
});

test('rejects content type, extension, and stored digest mismatches', async () => {
  const bytes = fs.readFileSync(path.join(__dirname, 'test-fixtures', 'fixed-question-four-choice.pdf'));
  const base = {
    fileName: 'source.pdf',
    fileType: 'fixed_questions',
    mimeType: 'application/pdf',
    bytes,
  };
  assert.equal((await validateDownloadDocument({ ...base, mimeType: 'text/html' })).code, 'SOURCE_FILE_INVALID');
  assert.equal((await validateDownloadDocument({ ...base, fileName: 'source.docx' })).code, 'SOURCE_FILE_INVALID');
  assert.equal((await validateDownloadDocument({ ...base, expectedSha256: '0'.repeat(64) })).code, 'SOURCE_FILE_INTEGRITY_FAILED');
  const pdfWithTrailingMetadata = Buffer.concat([bytes, Buffer.from('\nsource metadata\n')]);
  assert.equal((await validateDownloadDocument({ ...base, bytes: pdfWithTrailingMetadata })).ok, true);
});

test('accepts the CSV MIME aliases allowed by the existing Fixed Question upload route', async () => {
  const bytes = Buffer.from('question,answer\n2 + 2,4\n', 'utf8');
  for (const mimeType of ['text/csv', 'application/csv', 'application/vnd.ms-excel']) {
    const result = await validateDownloadDocument({
      fileName: 'fixed-questions.csv',
      fileType: 'fixed_questions',
      mimeType,
      bytes,
    });
    assert.equal(result.ok, true, mimeType);
    assert.equal(result.contentType, 'text/csv');
  }
});

test('safely reads only a contained regular upload path and never follows unsafe paths', (t) => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pr67-download-'));
  const uploads = path.join(root, 'uploads');
  fs.mkdirSync(uploads);
  const sourcePath = path.join(uploads, 'lesson.pdf');
  const bytes = Buffer.from('%PDF-1.4\n%%EOF');
  fs.writeFileSync(sourcePath, bytes);
  fs.writeFileSync(path.join(uploads, 'oversized.pdf'), '');
  fs.truncateSync(path.join(uploads, 'oversized.pdf'), 30 * 1024 * 1024 + 1);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const result = readUploadBytesSafely('/uploads/lesson.pdf', uploads);
  assert.equal(result.ok, true);
  assert.deepEqual(result.bytes, bytes);
  assert.equal(readUploadBytesSafely('/uploads/../outside.pdf', uploads).code, 'UNSAFE_UPLOAD_PATH');
  assert.equal(readUploadBytesSafely('/uploads/missing.pdf', uploads).code, 'SOURCE_FILE_UNAVAILABLE');
  assert.equal(readUploadBytesSafely('https://files.invalid/source.pdf', uploads).code, 'SOURCE_FILE_UNAVAILABLE');
  assert.equal(readUploadBytesSafely(null, uploads).code, 'SOURCE_FILE_UNAVAILABLE');
  assert.equal(readUploadBytesSafely('/uploads/oversized.pdf', uploads).code, 'SOURCE_FILE_TOO_LARGE');
});
