import path from 'node:path';
import { fileURLToPath } from 'node:url';
import swaggerJSDoc from 'swagger-jsdoc';

// Route files document themselves with `@openapi` JSDoc blocks.
// src/routes/*.ts in dev, dist/routes/*.js after a build.
const routesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'routes');

export const openapiSpec = swaggerJSDoc({
  definition: {
    openapi: '3.0.3',
    info: {
      title: 'NUSAskify API',
      version: '0.1.0',
      description: 'Internal policy Q&A: upload policy documents, search them, and ask questions with citations.',
    },
    tags: [
      { name: 'Documents', description: 'Upload, list, inspect and delete policy documents' },
      { name: 'Search', description: 'Find the chunks that match a question' },
      { name: 'System', description: 'Health check' },
    ],
    // Pieces the route files refer to with $ref.
    components: {
      parameters: {
        TenantId: {
          name: 'X-Tenant-Id',
          in: 'header',
          required: true,
          description:
            'The tenant (company or department) the caller belongs to. A request only ever sees this tenant\'s documents.',
          schema: { type: 'string', maxLength: 100 },
          example: 'nus-hr',
        },
        DocumentId: {
          name: 'id',
          in: 'path',
          required: true,
          description: 'Document id, as returned by the list.',
          schema: { type: 'integer', minimum: 1 },
        },
      },
      schemas: {
        Strategy: {
          type: 'string',
          enum: ['structure', 'semantic'],
          description:
            'How a document was split into chunks: `structure` follows its headings and paragraphs, `semantic` cuts where the meaning changes.',
        },
        Document: {
          type: 'object',
          description: 'One uploaded file: one version of one policy.',
          properties: {
            id: { type: 'integer', example: 3 },
            doc_key: {
              type: 'string',
              description: 'Shared by all versions of the same policy.',
              example: 'annual-leave-policy',
            },
            title: { type: 'string', example: 'Annual Leave Policy' },
            version: { type: 'integer', example: 2 },
            valid_from: { type: 'string', format: 'date', example: '2026-01-01' },
            valid_to: { type: 'string', format: 'date', nullable: true, description: 'null = no end date', example: null },
            status: {
              type: 'string',
              enum: ['active', 'expired'],
              description: 'active = the newest version of its policy; expired = replaced by a newer version.',
            },
            searchable: {
              type: 'boolean',
              description: 'True when questions can use this document today: it is active and today is inside its validity period.',
            },
            file_name: { type: 'string', example: 'annual-leave-policy.pdf' },
            file_type: { type: 'string', enum: ['pdf', 'docx'] },
            chunk_counts: {
              type: 'object',
              description: 'Number of chunks stored for each chunking strategy.',
              properties: { structure: { type: 'integer', example: 8 }, semantic: { type: 'integer', example: 6 } },
            },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
        Chunk: {
          type: 'object',
          properties: {
            id: { type: 'integer', example: 12 },
            strategy: { $ref: '#/components/schemas/Strategy' },
            chunk_index: { type: 'integer', description: 'Position within the document, starting at 0.', example: 0 },
            content: { type: 'string' },
          },
        },
        RetrievedChunk: {
          type: 'object',
          description: 'A chunk found by a search, with the document it comes from.',
          properties: {
            id: { type: 'integer', description: 'Chunk id.', example: 12 },
            document_id: { type: 'integer', example: 3 },
            document_title: { type: 'string', example: 'Remote Work Policy' },
            document_version: { type: 'integer', example: 2 },
            chunk_index: { type: 'integer', description: 'Position within the document, starting at 0.', example: 1 },
            score: {
              type: 'number',
              description: 'Cosine similarity between the question and the chunk. Higher means closer in meaning; 1 is the maximum.',
              example: 0.6713,
            },
            content: { type: 'string' },
          },
        },
        Error: {
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: {
                code: { type: 'string', description: 'Stable, machine-readable.', example: 'invalid_metadata' },
                message: { type: 'string', example: 'valid_from is required: the date the document takes effect (YYYY-MM-DD)' },
                details: {
                  type: 'array',
                  description: 'Present when several fields are wrong: one entry per field.',
                  items: {
                    type: 'object',
                    properties: { field: { type: 'string' }, message: { type: 'string' } },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  // swagger-jsdoc uses glob patterns, which need forward slashes even on Windows.
  apis: [path.join(routesDir, '*.{ts,js}').replaceAll('\\', '/')],
});
