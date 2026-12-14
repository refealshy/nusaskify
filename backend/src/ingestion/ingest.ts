import { config } from '../config.js';
import {
  type Document,
  getDocument,
  type NewChunkSet,
  saveDocument,
  versionExists,
  versionExistsError,
} from '../documents.js';
import { embedTexts } from '../embedding.js';
import type { UploadMetadata } from '../validation.js';
import { chunkBySemantics } from './chunk-semantic.js';
import { chunkByStructure } from './chunk-structure.js';
import { parseDocument, type UploadedFile } from './parse.js';
import { STRATEGIES, type Strategy } from './strategies.js';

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

  // 2. Chunk: blocks -> chunks. Every document is chunked in both ways, so that the
  //    two strategies can be compared on the same questions.
  const sizes = { maxChars: config.chunkMaxChars, minChars: config.chunkMinChars };
  const chunkTexts: Record<Strategy, string[]> = {
    structure: chunkByStructure(blocks, sizes),
    // Semantic chunking embeds every sentence to find where the meaning changes.
    semantic: await chunkBySemantics(blocks, sizes, embedTexts),
  };

  // 3. Embed: one vector per chunk.
  const chunkSets: NewChunkSet[] = [];
  for (const strategy of STRATEGIES) {
    const contents = chunkTexts[strategy];
    const embeddings = await embedTexts(contents);
    chunkSets.push({ strategy, chunks: contents.map((content, i) => ({ content, embedding: embeddings[i] })) });
  }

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
    chunkSets,
  );

  const document = await getDocument(tenantId, documentId);
  if (!document) throw new Error(`Document ${documentId} was stored but cannot be read back`);
  return document;
}
