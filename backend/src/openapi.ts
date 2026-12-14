import path from 'node:path';
import { fileURLToPath } from 'node:url';
import swaggerJSDoc from 'swagger-jsdoc';
import { config, MAX_TOP_K } from './config.js';

// Route files document themselves with `@openapi` JSDoc blocks.
// src/routes/*.ts in dev, dist/routes/*.js after a build.
const routesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'routes');

export const openapiSpec = swaggerJSDoc({
  definition: {
    openapi: '3.0.3',
    info: {
      title: 'NUSAskify API',
      version: '0.1.0',
      description: [
        'Internal policy Q&A: upload policy documents, search them, and ask questions with citations.',
        '**Errors.** Every error has the same body: `{ "error": { "code", "message", "details" } }`. ' +
          '`code` is stable and meant for programs, `message` for people; `details` is there when the problem is in the fields that were sent. ' +
          'Each endpoint lists the codes it can answer with. Besides those, any request can get 404 `not_found` (no such route), ' +
          '500 `internal_error`, and `bad_request` for a body the server could not take in (for example 413 for JSON of more than 100 kB).',
      ].join('\n\n'),
    },
    tags: [
      { name: 'Documents', description: 'Upload, list, inspect and delete policy documents' },
      { name: 'Search', description: 'Find the chunks that match a question' },
      { name: 'Ask', description: 'Answer a question from the selected documents, with citations' },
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
            "The tenant (company or department) the caller belongs to. A request only ever sees this tenant's documents. " +
            'Without it the answer is 400 `tenant_required`; longer than 100 characters, 400 `tenant_invalid`.',
          schema: { type: 'string', maxLength: 100 },
          example: 'nus-hr',
        },
        DocumentId: {
          name: 'id',
          in: 'path',
          required: true,
          description: 'Document id, as returned by the list.',
          schema: { type: 'integer', minimum: 1, maximum: 999999999 },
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
        QuestionRequest: {
          type: 'object',
          description: 'A question, and the documents to look for the answer in. The body of both `/api/search` and `/api/ask`.',
          required: ['question', 'document_ids'],
          properties: {
            question: { type: 'string', maxLength: 1000, example: 'Can I work from home?' },
            document_ids: {
              type: 'array',
              minItems: 1,
              maxItems: 100,
              items: { type: 'integer', minimum: 1 },
              description: 'The documents to search in, by id (see the document list).',
              example: [1, 2],
            },
            top_k: {
              type: 'integer',
              minimum: 1,
              maximum: MAX_TOP_K,
              description: `How many chunks to retrieve at most. Default ${config.searchTopK} (\`SEARCH_TOP_K\`).`,
              example: 3,
            },
            strategy: {
              allOf: [{ $ref: '#/components/schemas/Strategy' }],
              description: 'Which set of chunks to search in. Default `semantic`.',
              example: 'semantic',
            },
          },
        },
        Citation: {
          type: 'object',
          description: 'Points at the chunk an answer is taken from: one of the retrieved chunks.',
          properties: {
            chunk_id: { type: 'integer', description: 'The `id` of an entry of `chunks`.', example: 12 },
            document_id: { type: 'integer', example: 3 },
            document_title: { type: 'string', example: 'Remote Work Policy' },
            document_version: { type: 'integer', example: 2 },
            chunk_index: { type: 'integer', description: 'Position within the document, starting at 0.', example: 1 },
          },
        },
        Health: {
          type: 'object',
          properties: {
            ok: { type: 'boolean', description: 'True when everything below is ready.' },
            database: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                pgvector: { type: 'string', description: 'Version of the vector extension. Present when ok.', example: '1.0.0' },
                error: { type: 'string', description: 'Present when not ok.' },
              },
            },
            ollama: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                host: { type: 'string', example: 'http://127.0.0.1:11434' },
                missing: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'The configured models that are not pulled. Present when Ollama answered.',
                  example: [],
                },
                error: { type: 'string', description: 'Present when Ollama did not answer.' },
              },
            },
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
                  description: 'Present when the problem is in the fields that were sent: one entry per problem, with the field it is about.',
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
