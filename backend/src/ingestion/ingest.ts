import { config } from '../config.js';
import { type Document, getDocument, saveDocument, versionExists, versionExistsError } from '../documents.js';
import { embedTexts } from '../embedding.js';
import type { UploadMetadata } from '../validation.js';
import { chunkByStructure } from './chunk-structure.js';
import { parseDocument, type UploadedFile } from './parse.js';

export type IngestInput = {
  tenantId: string;
  file: UploadedFile;
  metadata: UploadMetadata;
};

/**
 * The ingestion pipeline: parse -> chunk -> embed -> index.
 *
 * Nothing is written until every earlier step has succeeded, and the write itself is
 * one transaction. A file that cannot be parsed or embedded leaves no trace.
 */
export async function ingestDocument({ tenantId, file, metadata }: IngestInput): Promise<Document> {
  // Fail fast on a duplicate version, before the slow steps. saveDocument checks
  // again inside its transaction.
  if (await versionExists(tenantId, metadata.docKey, metadata.version)) {
    throw versionExistsError(metadata.docKey, metadata.version);
  }

  // 1. Parse: file -> blocks of text (headings, paragraphs, list items).
  const { fileType, blocks } = await parseDocument(file);

  // 2. Chunk: blocks -> chunks.
  const structureChunks = chunkByStructure(blocks, {
    maxChars: config.chunkMaxChars,
    minChars: config.chunkMinChars,
  });

  // 3. Embed: one vector per chunk.
  const embeddings = await embedTexts(structureChunks);

  // 4. Index: the document row and its chunks, with vectors, in one transaction.
  const documentId = await saveDocument(
    {
      tenantId,
      docKey: metadata.docKey,
      title: metadata.title,
      version: metadata.version,
      validFrom: metadata.validFrom,
      validTo: metadata.validTo,
      fileName: file.name,
      fileType,
    },
    [
      {
        strategy: 'structure',
        chunks: structureChunks.map((content, i) => ({ content, embedding: embeddings[i] })),
      },
    ],
  );

  const document = await getDocument(tenantId, documentId);
  if (!document) throw new Error(`Document ${documentId} was stored but cannot be read back`);
  return document;
}
