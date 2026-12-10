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
  },
  // swagger-jsdoc uses glob patterns, which need forward slashes even on Windows.
  apis: [path.join(routesDir, '*.{ts,js}').replaceAll('\\', '/')],
});
