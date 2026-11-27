// Extracts plain text from a resume/job-description file (PDF or DOCX) so it can be
// dropped into the existing Settings textareas. No OCR — text layer only.
const fs = require('fs');
const path = require('path');

const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 200_000;

async function parseDocumentFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext !== '.pdf' && ext !== '.docx') {
    throw new Error('Unsupported file type: ' + (ext || '(none)') + '. Use a PDF or DOCX file.');
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error('Choose a regular PDF or DOCX file.');
  if (stat.size > MAX_DOCUMENT_BYTES) throw new Error('That document is too large. Choose a PDF or DOCX under 20 MB.');
  const buf = fs.readFileSync(filePath);
  let text;
  if (ext === '.pdf') {
    const pdfParse = require('pdf-parse');
    const res = await pdfParse(buf);
    text = res.text || '';
  } else if (ext === '.docx') {
    const mammoth = require('mammoth');
    const res = await mammoth.extractRawText({ buffer: buf });
    text = res.value || '';
  }
  return text.trim().slice(0, MAX_EXTRACTED_CHARS);
}

module.exports = { parseDocumentFile, MAX_DOCUMENT_BYTES, MAX_EXTRACTED_CHARS };
