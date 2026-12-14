import pgvector from 'pgvector/pg';
import { pool } from './db.js';
import { HttpError } from './errors.js';
import type { Strategy } from './ingestion/strategies.js';

/** A document as the API returns it. */
export type Document = {
  id: number;
  doc_key: string;
  title: string;
  version: number;
  /** YYYY-MM-DD */
  valid_from: string;
  /** YYYY-MM-DD, or null when there is no end date. */
  valid_to: string | null;
  /** 'active' = newest version of its policy; 'expired' = replaced by a newer one. */
  status: 'active' | 'expired';
  /** True when questions can use it today: status is active and today is inside the validity period. */
  searchable: boolean;
  file_name: string;
  file_type: 'pdf' | 'docx';
  chunk_counts: Record<Strategy, number>;
  created_at: Date;
};

export type Chunk = { id: number; strategy: Strategy; chunk_index: number; content: string };

export type NewDocument = {
  tenantId: string;
  docKey: string;
  title: string;
  version: number;
  validFrom: string;
  validTo: string | null;
  fileName: string;
  fileType: 'pdf' | 'docx';
};
export type NewChunk = { content: string; embedding: number[] };
export type NewChunkSet = { strategy: Strategy; chunks: NewChunk[] };

/**
 * Today's date (YYYY-MM-DD) on this server's clock. Queries get it as a parameter
 * instead of using the database's current_date, which follows the database's time
 * zone (UTC in the Docker image) and so changes hours later than the local date.
 */
export function today(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * SQL condition: document `d` may be used to answer questions on the given date.
 * That is, it is the newest version of its policy and the date is inside its validity
 * period. The document list and retrieval both use it, so they cannot disagree.
 */
export const searchableOn = (dateParam: string) =>
  `(d.status = 'active' AND d.valid_from <= ${dateParam}::date AND (d.valid_to IS NULL OR d.valid_to >= ${dateParam}::date))`;

// $1 = tenant, $2 = today
const SELECT_DOCUMENTS = `
  SELECT d.id, d.doc_key, d.title, d.version, d.valid_from, d.valid_to, d.status,
         ${searchableOn('$2')} AS searchable,
         d.file_name, d.file_type, d.created_at,
         jsonb_build_object(
           'structure', (SELECT count(*) FROM chunks c WHERE c.document_id = d.id AND c.strategy = 'structure'),
           'semantic',  (SELECT count(*) FROM chunks c WHERE c.document_id = d.id AND c.strategy = 'semantic')
         ) AS chunk_counts
  FROM documents d
  WHERE d.tenant_id = $1`;

/** All versions of all the tenant's documents: policies in alphabetical order, newest version first. */
export async function listDocuments(tenantId: string): Promise<Document[]> {
  const { rows } = await pool.query<Document>(`${SELECT_DOCUMENTS} ORDER BY d.doc_key, d.version DESC`, [
    tenantId,
    today(),
  ]);
  return rows;
}

/** One document, or null when the tenant has no document with this id. */
export async function getDocument(tenantId: string, id: number): Promise<Document | null> {
  const { rows } = await pool.query<Document>(`${SELECT_DOCUMENTS} AND d.id = $3`, [tenantId, today(), id]);
  return rows[0] ?? null;
}

/** A document's chunks in reading order. The join on documents keeps other tenants out. */
export async function listChunks(tenantId: string, documentId: number, strategy?: Strategy): Promise<Chunk[]> {
  const { rows } = await pool.query<Chunk>(
    `SELECT c.id, c.strategy, c.chunk_index, c.content
     FROM chunks c
     JOIN documents d ON d.id = c.document_id
     WHERE d.tenant_id = $1 AND d.id = $2 AND ($3::text IS NULL OR c.strategy = $3)
     ORDER BY c.strategy, c.chunk_index`,
    [tenantId, documentId, strategy ?? null],
  );
  return rows;
}

/** Deletes a document; its chunks go with it (ON DELETE CASCADE). False when there was nothing to delete. */
export async function deleteDocument(tenantId: string, id: number): Promise<boolean> {
  const { rowCount } = await pool.query('DELETE FROM documents WHERE tenant_id = $1 AND id = $2', [tenantId, id]);
  return rowCount === 1;
}

export async function versionExists(tenantId: string, docKey: string, version: number): Promise<boolean> {
  const { rowCount } = await pool.query(
    'SELECT 1 FROM documents WHERE tenant_id = $1 AND doc_key = $2 AND version = $3',
    [tenantId, docKey, version],
  );
  return rowCount === 1;
}

export function versionExistsError(docKey: string, version: number): HttpError {
  return new HttpError(
    409,
    'version_exists',
    `Version ${version} of "${docKey}" is already uploaded. Use a different version number, or delete the existing one first.`,
  );
}

/**
 * Stores a document with its chunks, all or nothing, and applies the version rule:
 * the highest version of a policy is 'active', every lower one is 'expired'.
 * Returns the new document's id.
 */
export async function saveDocument(doc: NewDocument, chunkSets: NewChunkSet[]): Promise<number> {
  const policy = [doc.tenantId, doc.docKey];
  const client = await pool.connect();
  // While a connection is out of the pool, a lost connection is reported on the
  // connection itself, and again nobody listening would end the process. The query
  // that was running fails too, and that failure is the one that gets handled.
  const alreadyReported = () => {};
  client.on('error', alreadyReported);
  try {
    await client.query('BEGIN');
    // One upload at a time per policy. Without this, two uploads running together
    // could both conclude that they are the newest version.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [policy.join('\n')]);

    const { rows: existing } = await client.query<{ version: number }>(
      'SELECT version FROM documents WHERE tenant_id = $1 AND doc_key = $2',
      policy,
    );
    if (existing.some((row) => row.version === doc.version)) throw versionExistsError(doc.docKey, doc.version);

    const isNewest = existing.every((row) => row.version < doc.version);
    if (isNewest) {
      await client.query(
        "UPDATE documents SET status = 'expired' WHERE tenant_id = $1 AND doc_key = $2 AND status = 'active'",
        policy,
      );
    }

    const inserted = await client.query<{ id: number }>(
      `INSERT INTO documents (tenant_id, doc_key, title, version, valid_from, valid_to, status, file_name, file_type)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [
        doc.tenantId,
        doc.docKey,
        doc.title,
        doc.version,
        doc.validFrom,
        doc.validTo,
        isNewest ? 'active' : 'expired',
        doc.fileName,
        doc.fileType,
      ],
    );
    const documentId = inserted.rows[0].id;

    for (const { strategy, chunks } of chunkSets) {
      // One statement for all chunks of a strategy: two parallel arrays, numbered in order.
      await client.query(
        `INSERT INTO chunks (document_id, strategy, chunk_index, content, embedding)
         SELECT $1::int, $2::text, t.position - 1, t.content, t.embedding::vector
         FROM unnest($3::text[], $4::text[]) WITH ORDINALITY AS t(content, embedding, position)`,
        [documentId, strategy, chunks.map((chunk) => chunk.content), chunks.map((chunk) => pgvector.toSql(chunk.embedding))],
      );
    }

    await client.query('COMMIT');
    return documentId;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    // The unique constraints are the last line of defence against a duplicate version.
    if ((err as { code?: string }).code === '23505') throw versionExistsError(doc.docKey, doc.version);
    throw err;
  } finally {
    client.removeListener('error', alreadyReported);
    client.release();
  }
}
