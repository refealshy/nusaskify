import { config } from '../config.js';
import { HttpError } from '../errors.js';
import type { Block } from './blocks.js';
import { parseDocx } from './parse-docx.js';
import { parsePdf } from './parse-pdf.js';

export type FileType = 'pdf' | 'docx';
export type UploadedFile = { name: string; buffer: Buffer };
export type ParsedDocument = { fileType: FileType; blocks: Block[] };

const MIN_TEXT_CHARS = 20;

/** Step 1 of ingestion: an uploaded file -> ordered blocks of text. */
export async function parseDocument(file: UploadedFile): Promise<ParsedDocument> {
  const fileType = detectFileType(file);
  const blocks = fileType === 'pdf' ? await parsePdf(file.buffer) : await parseDocx(file.buffer);

  const textLength = blocks.reduce((sum, block) => sum + block.text.length, 0);
  if (textLength < MIN_TEXT_CHARS) {
    throw new HttpError(
      422,
      'file_has_no_text',
      'No text could be extracted from the file. If it is a scanned PDF, it is a picture of text and needs OCR first.',
    );
  }
  // The size of the file says little about the amount of text: a DOCX is compressed,
  // and 30 kB of it can unpack to millions of characters. Every sentence of that text
  // would be embedded, so the text has a limit of its own.
  if (textLength > config.maxDocumentChars) {
    throw new HttpError(
      413,
      'document_too_long',
      `The file holds ${textLength} characters of text. The limit is ${config.maxDocumentChars} (MAX_DOCUMENT_CHARS).`,
    );
  }
  return { fileType, blocks };
}

const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const OLD_OFFICE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]);

/**
 * Decides the type from the file's content, not from its name or the MIME type the
 * client sent: both are easy to get wrong, and the parsers only care about the bytes.
 */
export function detectFileType(file: UploadedFile): FileType {
  const { buffer, name } = file;
  if (buffer.subarray(0, 1024).includes('%PDF-')) return 'pdf';

  // A DOCX is a ZIP archive made the Office way: it lists its parts in [Content_Types].xml
  // and keeps the document under word/. Usually that is word/document.xml, but the name
  // is free. XLSX and PPTX files are made the same way, with xl/ and ppt/ instead. A ZIP
  // stores the names of its files as plain text, so they can be looked for in the bytes.
  const start = buffer.subarray(0, 4);
  if (start.equals(ZIP_MAGIC) && buffer.includes('[Content_Types].xml') && buffer.includes('word/')) return 'docx';

  if (start.equals(OLD_OFFICE_MAGIC)) {
    throw new HttpError(
      415,
      'unsupported_file_type',
      `"${name}" is in an old Office format (.doc), or is protected with a password. Save it as .docx, without a password, and upload it again.`,
    );
  }
  throw new HttpError(
    415,
    'unsupported_file_type',
    `"${name}" is not a PDF or DOCX file. Only PDF and DOCX files are supported.`,
  );
}
