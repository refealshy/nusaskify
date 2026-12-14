import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { apiNotFound, errorHandler } from './errors.js';
import { requireTenant } from './middleware/tenant.js';
import { openapiSpec } from './openapi.js';
import { askRouter } from './routes/ask.js';
import { documentsRouter } from './routes/documents.js';
import { healthRouter } from './routes/health.js';
import { searchRouter } from './routes/search.js';

export const app = express();

app.use(express.json());

// Interactive API docs (Swagger UI) and the raw OpenAPI spec.
app.get('/api-docs.json', (_req, res) => {
  res.json(openapiSpec);
});
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(openapiSpec));

app.use('/api', healthRouter);

// Everything under these paths works on one tenant's data, so it needs the tenant header.
app.use(['/api/documents', '/api/search', '/api/ask'], requireTenant);
app.use('/api', documentsRouter);
app.use('/api', searchRouter);
app.use('/api', askRouter);

app.use('/api', apiNotFound);
app.use(errorHandler);
