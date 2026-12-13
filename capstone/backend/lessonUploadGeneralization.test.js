const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const {
  DOCX_MIME_TYPE,
  PPTX_MIME_TYPE,
  extractLessonText,
  validateLessonUploadFile,
} = require('./lessonTextExtraction');
const {
  allocateLessonQuestionTargets,
  resolveLessonTopicSections,
} = require('./lessonTopicExtraction');
const { generateLessonQuestionsInBatches } = require('./lessonQuestionGeneration');

const xmlEscape = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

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
    localHeader.writeUInt16LE(0, 6);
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
    centralHeader.writeUInt16LE(0, 8);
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

const createPptx = (slides) => {
  const slideIds = slides.map((_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 1}"/>`).join('');
  const relationships = slides.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${index + 1}.xml"/>`).join('');
  const slideEntries = slides.map((lines, slideIndex) => {
    const paragraphs = lines.map((line) => `<a:p><a:r><a:t>${xmlEscape(line)}</a:t></a:r></a:p>`).join('');
    return [`ppt/slides/slide${slideIndex + 1}.xml`, `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody>${paragraphs}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`];
  });
  const slideOverrides = slides.map((_, index) => `<Override PartName="/ppt/slides/slide${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join('');
  return createZip([
    ['[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>${slideOverrides}</Types>`],
    ['ppt/presentation.xml', `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>${slideIds}</p:sldIdLst></p:presentation>`],
    ['ppt/_rels/presentation.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships}</Relationships>`],
    ...slideEntries,
  ]);
};

const createDocx = ({ paragraphs, tableRows = [] }) => {
  const paragraphXml = paragraphs.map((text) => `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`).join('');
  const tableXml = tableRows.length ? `<w:tbl>${tableRows.map((row) => `<w:tr>${row.map((cell) => `<w:tc><w:p><w:r><w:t>${xmlEscape(cell)}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>` : '';
  const documentXml = `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphXml}${tableXml}<w:sectPr/></w:body></w:document>`;
  return createZip([
    ['[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ['word/document.xml', documentXml],
  ]);
};

const PDF_MIME_TYPE = 'application/pdf';
const fixtureDefinitions = [
  {
    grade: 1,
    filename: 'tower-height-observation.notes.pdf',
    format: 'pdf',
    heading: 'Comparing Kite Tower Heights',
    paragraphs: [
      'Tower A reaches 8 cm and Tower B reaches 5 cm. Since 8 > 5, Tower A is 3 cm taller.',
    ],
    pdfText: 'Comparing Kite Tower Heights\nTower A reaches 8 cm and Tower B reaches 5 cm. Since 8 > 5, Tower A is 3 cm taller.',
  },
  {
    grade: 2,
    filename: 'paper-folding-field-guide.docx',
    format: 'docx',
    heading: '## Sharing Paper Strips',
    paragraphs: ['## Sharing Paper Strips', 'Fold each paper strip into four equal parts. Three of the four parts are shaded, so 3/4 of the strip is shaded.'],
    tableRows: [['Strip', 'Equal parts', 'Shaded parts'], ['A', '4', '3']],
  },
  {
    grade: 3,
    filename: 'garden-path-walkthrough.v7.pptx',
    format: 'pptx',
    heading: 'Lesson II — Measuring Garden Paths',
    slides: [
      ['Lesson II — Measuring Garden Paths', 'A rectangular path is 8 m long and 5 m wide.'],
      ['Walk around every side: P = 2 × (8 + 5) = 26 m.', 'The perimeter is the distance around the outside.'],
    ],
  },
  {
    grade: 4,
    filename: 'rainforest-map-scale-handout.pdf',
    format: 'pdf',
    heading: 'MATHEMATICS — Scale Maps',
    paragraphs: [
      'The map scale is 1:250. A trail measuring 3 cm on the map represents 750 cm on the ground because 3 × 250 = 750.',
      'Convert centimeters to meters by dividing the distance by 100. Check the units before reporting a real-world distance.',
    ],
    pdfText: 'MATHEMATICS — Scale Maps\nThe map scale is 1:250. A trail measuring 3 cm on the map represents 750 cm on the ground because 3 x 250 = 750.\nConvert centimeters to meters by dividing the distance by 100. Check the units before reporting a real-world distance.',
  },
  {
    grade: 5,
    filename: 'input-output-pattern-lab.docx',
    format: 'docx',
    heading: 'Topic: Pattern Machines',
    paragraphs: ['Topic: Pattern Machines', 'A machine produces 3n + 4 for input n. When n = 5, the output is 3 × 5 + 4 = 19.', 'Compare outputs for different inputs and describe how the rule changes each value.'],
    tableRows: [['Input n', 'Rule', 'Output'], ['5', '3n + 4', '19'], ['7', '3n + 4', '25']],
  },
  {
    grade: 6,
    filename: 'rainfall-data-station-slides.pptx',
    format: 'pptx',
    heading: 'Unit 4: Comparing Storm Data Sets',
    slides: [
      ['Unit 4: Comparing Storm Data Sets', 'Rainfall in millimeters: 12, 18, 21, 9.'],
      ['Sort the data: 9, 12, 18, 21.', 'Mean = (12 + 18 + 21 + 9) ÷ 4 = 15 mm.', 'Median = (12 + 18) ÷ 2 = 15 mm.'],
    ],
  },
];

const buildFixture = (fixture, tempDir) => {
  if (fixture.format === 'pdf') {
    return {
      file: { originalname: fixture.filename, mimetype: PDF_MIME_TYPE, buffer: Buffer.from('%PDF-1.7 synthetic text lesson') },
      options: { extractPdfText: async () => fixture.pdfText },
    };
  }
  if (fixture.format === 'docx') {
    return {
      file: { originalname: fixture.filename, mimetype: DOCX_MIME_TYPE, buffer: createDocx(fixture) },
      options: {},
    };
  }
  const pptxPath = path.join(tempDir, fixture.filename);
  fs.writeFileSync(pptxPath, createPptx(fixture.slides));
  return {
    file: { originalname: fixture.filename, mimetype: PPTX_MIME_TYPE, path: pptxPath },
    options: {},
  };
};

test('newly authored PDF, PPTX, and DOCX lessons generalize across grades, difficulties, and exact counts', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-generalization-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  for (const fixture of fixtureDefinitions) {
    const { file, options } = buildFixture(fixture, tempDir);
    const bytes = file.buffer || fs.readFileSync(file.path);
    assert.equal(validateLessonUploadFile(file, bytes), '', `${fixture.filename} must pass the normal signature and MIME checks`);
    const lessonText = await extractLessonText(file, options);
    assert.ok(lessonText.length > 0, `${fixture.filename} must yield readable lesson text`);
    assert.match(lessonText, new RegExp(fixture.heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), `${fixture.filename} heading must survive extraction`);

    for (const difficulty of ['Easy', 'Normal', 'Hard']) {
      const gradeLevel = `Grade ${fixture.grade}`;
      const sections = resolveLessonTopicSections({ lessonText, gradeLevel, difficulty });
      assert.ok(sections.length >= 1, `${fixture.filename} should provide detected section(s) for ${gradeLevel}/${difficulty}`);
      for (const questionCount of [20, 30]) {
        const allocation = allocateLessonQuestionTargets({ sections, questionCount });
        assert.equal(allocation.reduce((sum, section) => sum + section.target_count, 0), questionCount);
        let nextQuestion = 0;
        const generated = await generateLessonQuestionsInBatches({
          lessonText,
          title: fixture.filename,
          gradeLevel,
          difficulty,
          questionCount,
          batchSize: 25,
          maxBatchAttempts: 1,
          generateBatch: async ({ questionCount: batchCount, lessonText: receivedText, title, gradeLevel: receivedGrade, difficulty: receivedDifficulty }) => {
            assert.equal(receivedText, lessonText);
            assert.equal(title, fixture.filename);
            assert.equal(receivedGrade, gradeLevel);
            assert.equal(receivedDifficulty, difficulty);
            return Array.from({ length: batchCount }, () => {
              const number = ++nextQuestion;
              return {
                question: `${fixture.filename} synthetic item ${number}`,
                options: [`${number}`, `${number + 1}`, `${number + 2}`, `${number + 3}`],
                correct_answer: `${number}`,
              };
            });
          },
        });
        assert.equal(generated.length, questionCount, `${fixture.filename} ${gradeLevel}/${difficulty} must preserve the exact ${questionCount}-question target`);
      }
    }
  }
});
