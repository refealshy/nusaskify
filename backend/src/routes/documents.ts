import { type RequestHandler, Router } from 'express';
import multer from 'multer';
import { config } from '../config.js';
import { deleteDocument, getDocument, listChunks, listDocuments } from '../documents.js';
import { HttpError } from '../errors.js';
import { ingestDocument } from '../ingestion/ingest.js';
import { cleanText } from '../text.js';
import { readId, readStrategy, readUploadMetadata } from '../validation.js';

export const documentsRouter = Router();

const upload = multer({
  storage: multer.memoryStorage(), // the file is parsed straight from memory, never written to disk
  limits: {
    fileSize: config.maxUploadBytes,
    files: 1,
    // The form has five short text fields. Without these limits it could bring any
    // number of fields of a megabyte each, and all of them would be read into memory.
    fields: 20,
    fieldSize: 10 * 1024,
    parts: 25,
  },
  defParamCharset: 'utf8', // file names arrive as UTF-8; the default (latin1) garbles accented names
});

/** Receives one file in the form field "file", and turns multer's errors into ours. */
const receiveFile: RequestHandler = (req, res, next) => {
  upload.single('file')(req, res, (err: unknown) => {
    if (err === undefined || err === null) return next();
    next(toUploadError(err));
  });
};

function toUploadError(err: unknown): HttpError {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      const megabytes = Math.round(config.maxUploadBytes / 1024 / 1024);
      return new HttpError(413, 'file_too_large', `The file is larger than the ${megabytes} MB limit`);
    }
    if (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT') {
      return new HttpError(400, 'unexpected_file', 'Send exactly one file, in the form field named "file"');
    }
  }
  const reason = err instanceof Error ? err.message : String(err);
  return new HttpError(400, 'invalid_upload', `The upload could not be read: ${reason}`);
}

function documentNotFound(id: number): HttpError {
  // The same answer whether the id does not exist or belongs to another tenant.
  return new HttpError(404, 'document_not_found', `No document with id ${id}`);
}

/**
 * @openapi
 * /api/documents:
 *   post:
 *     summary: Upload a document and run ingestion (parse, chunk, embed, index)
 *     description: |
 *       Accepts a PDF or DOCX file with its metadata. The text is extracted, split into
 *       chunks, embedded and stored. Nothing is stored if any step fails.
 *
 *       **Chunking.** Every document is chunked twice, and both sets of chunks are stored:
 *       - `semantic`: the text is cut where the meaning changes, found by comparing the
 *         embedding of each sentence with that of the next one;
 *       - `structure`: the text is cut along its headings, or its paragraphs when it has
 *         no headings.
 *
 *       **Versions.** Documents with the same `doc_key` are versions of one policy. The
 *       highest version is `active`; every lower version is `expired`, whatever order they
 *       are uploaded in. Expired versions are kept but never used to answer questions.
 *     tags: [Documents]
 *     parameters:
 *       - $ref: '#/components/parameters/TenantId'
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [file, title, version, valid_from]
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *                 description: >-
 *                   A PDF or DOCX file. Other types are rejected. By default at most 10 MB
 *                   (`MAX_UPLOAD_MB`) holding at most 1,000,000 characters of text (`MAX_DOCUMENT_CHARS`).
 *               title:
 *                 type: string
 *                 maxLength: 200
 *                 example: Annual Leave Policy
 *               version:
 *                 type: integer
 *                 minimum: 1
 *                 maximum: 999999
 *                 example: 1
 *               valid_from:
 *                 type: string
 *                 format: date
 *                 description: First day the document is in effect.
 *                 example: '2026-01-01'
 *               valid_to:
 *                 type: string
 *                 format: date
 *                 description: Last day the document is in effect. Leave out for no end date.
 *               doc_key:
 *                 type: string
 *                 maxLength: 100
 *                 description: >-
 *                   Identifies the policy across its versions. Leave out to derive it from the
 *                   title ("Annual Leave Policy" becomes "annual-leave-policy"). It is always
 *                   stored in that form: lowercase letters, digits and hyphens. A title whose
 *                   key would be longer than 100 characters needs a `doc_key` to be given.
 *     responses:
 *       201:
 *         description: The document was ingested
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 document:
 *                   $ref: '#/components/schemas/Document'
 *       400:
 *         description: >-
 *           `tenant_required`, `tenant_invalid`, `file_required`, `file_empty`, `unexpected_file` (more
 *           than one file, or a file in a field other than `file`), `invalid_upload` (the form
 *           could not be read, or holds too many or too long fields), or `invalid_metadata`
 *           (metadata missing or wrong; `details` lists each field)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       409:
 *         description: "`version_exists`: this version of the policy is already uploaded"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       413:
 *         description: "`file_too_large`, or `document_too_long`: the file holds more text than is allowed"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       415:
 *         description: "`unsupported_file_type`: the file is not a PDF or DOCX"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       422:
 *         description: >-
 *           `file_unreadable`, `file_password_protected`, or `file_has_no_text` (for example a scanned PDF)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       503:
 *         description: "`embedding_unavailable`: the embedding model did not answer"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
documentsRouter.post('/documents', receiveFile, async (req, res) => {
  const file = req.file;
  if (!file) {
    throw new HttpError(
      400,
      'file_required',
      'Send the document as multipart/form-data, with the file in a field named "file"',
    );
  }
  if (file.size === 0) throw new HttpError(400, 'file_empty', `"${file.originalname}" is empty`);

  const metadata = readUploadMetadata(req.body);
  // Keep only the file's own name: some clients send a whole path.
  const name = cleanText(file.originalname.replace(/^.*[\\/]/, '')).slice(0, 255) || 'document';
  const document = await ingestDocument({
    tenantId: req.tenantId,
    file: { name, buffer: file.buffer },
    metadata,
  });
  res.status(201).json({ document });
});

/**
 * @openapi
 * /api/documents:
 *   get:
 *     summary: List the tenant's documents
 *     description: Every version of every policy, ordered by policy and then newest version first.
 *     tags: [Documents]
 *     parameters:
 *       - $ref: '#/components/parameters/TenantId'
 *     responses:
 *       200:
 *         description: The tenant's documents
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 documents:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Document'
 *       400:
 *         description: "`tenant_required` or `tenant_invalid`"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
documentsRouter.get('/documents', async (req, res) => {
  res.json({ documents: await listDocuments(req.tenantId) });
});

/**
 * @openapi
 * /api/documents/{id}/chunks:
 *   get:
 *     summary: Show a document's chunks (for debugging)
 *     tags: [Documents]
 *     parameters:
 *       - $ref: '#/components/parameters/TenantId'
 *       - $ref: '#/components/parameters/DocumentId'
 *       - name: strategy
 *         in: query
 *         description: Only the chunks made with this chunking strategy. Leave out for all of them.
 *         schema:
 *           $ref: '#/components/schemas/Strategy'
 *     responses:
 *       200:
 *         description: The document and its chunks, in reading order
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 document:
 *                   $ref: '#/components/schemas/Document'
 *                 chunks:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Chunk'
 *       400:
 *         description: "`tenant_required`, `tenant_invalid`, `invalid_id` or `invalid_strategy`"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       404:
 *         description: "`document_not_found`: no such document for this tenant"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
documentsRouter.get('/documents/:id/chunks', async (req, res) => {
  const id = readId(req.params.id);
  const strategy = readStrategy(req.query.strategy);
  const document = await getDocument(req.tenantId, id);
  if (!document) throw documentNotFound(id);
  res.json({ document, chunks: await listChunks(req.tenantId, id, strategy) });
});

/**
 * @openapi
 * /api/documents/{id}:
 *   delete:
 *     summary: Delete a document and its chunks
 *     description: >-
 *       Deletes this one version. Other versions of the same policy are left as they are:
 *       deleting the active version does not bring an expired one back.
 *     tags: [Documents]
 *     parameters:
 *       - $ref: '#/components/parameters/TenantId'
 *       - $ref: '#/components/parameters/DocumentId'
 *     responses:
 *       204:
 *         description: Deleted
 *       400:
 *         description: "`tenant_required`, `tenant_invalid` or `invalid_id`"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       404:
 *         description: "`document_not_found`: no such document for this tenant"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
documentsRouter.delete('/documents/:id', async (req, res) => {
  const id = readId(req.params.id);
  if (!(await deleteDocument(req.tenantId, id))) throw documentNotFound(id);
  res.status(204).end();
});
